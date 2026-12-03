import { isDuplicateKeyError, trusted, withTxn } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import Papa from 'papaparse';
import { Types, type ClientSession, type Connection } from 'mongoose';
import { z } from 'zod';
import { recordAudit } from '../audit';
import { assertCan } from '../authz/policy';
import { currentContext, type RequestContext } from '../context';
import { enqueue, type OutboxModel } from '../jobs/outbox';
import type { SecretBox } from '../secret-box';
import type { CoreModels } from '../models';
import {
  CONSENT_SCOPES,
  CONSENT_SOURCES,
  CUSTOM_FIELD_TYPES,
  type ConsentScope,
  type ConsentSource,
  type ConsentStatus,
  type ContactDoc,
  type ContactModels,
  type ImportRow,
  type SegmentFilter,
} from './models';
import { csvSafeCell, normalizePhone, phoneHash } from './phone';

export interface ContactsDeps {
  conn: Connection;
  core: CoreModels;
  contacts: ContactModels;
  now: () => Date;
  tokenKey: string;
  /** Outbox for queued import/export (5d); required by `requestImportCommit` / `requestExport`. */
  outbox?: OutboxModel;
  /** Encrypts export files at rest (5d review 5d-03); required by queued exports. */
  box?: SecretBox;
  /** CRM-014 default per-org contact quota (plan-configurable later). */
  contactQuota?: number;
}

const DEFAULT_QUOTA = 10_000;
const MAX_IMPORT_BYTES = 10 * 1024 * 1024; // CRM-003
const MAX_CUSTOM_FIELDS = 25; // CRM-007
const IMPORT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ALL_OPTED_OUT = {
  marketing: 'opted_out',
  utility: 'opted_out',
  authentication: 'opted_out',
} as const;

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw new AppError('VALIDATION_FAILED', r.error.issues[0]?.message ?? 'Invalid input', {
      fields: r.error.issues.map((i) => i.path.join('.')),
    });
  }
  return r.data;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const notErased = () => trusted({ $exists: false }) as unknown as Date;

function oid(id: string, what = 'Contact'): Types.ObjectId {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', `${what} not found`);
  return new Types.ObjectId(id);
}

/** Support agents may only touch contacts in their conversations (inbox arrives in 5g). */
const SUPPORT_CONSTRAINTS = { contact_in_conversation: () => false };

/**
 * Per-contact authorization: when the role could act on *some* contacts but this one is not
 * visible to it, answer 404 rather than 403 (SEC-001 status policy, 5c review C5c-09).
 */
function assertContactAccess(
  ctx: RequestContext | undefined,
  action: Parameters<typeof assertCan>[1],
  constraints: Record<string, () => boolean> = SUPPORT_CONSTRAINTS,
) {
  try {
    return assertCan(ctx, action, { constraints });
  } catch (err) {
    if (err instanceof AppError && err.code === 'FORBIDDEN' && err.details?.constraint) {
      throw new AppError('NOT_FOUND', 'Contact not found');
    }
    throw err;
  }
}

const tagSchema = z.string().trim().min(1).max(40);
const contactInput = z.strictObject({
  phone: z.string().min(1, 'Phone number is required'),
  name: z.string().trim().max(200).optional(),
  email: z.union([z.email(), z.literal('')]).optional(),
  language: z.string().max(10).optional(),
  tags: z.array(tagSchema).max(50).optional(),
  customFields: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .optional(),
});

/** Phase 5c: India default (A-02); per-organization default countries arrive with org settings. */
/**
 * Serialises quota-relevant writes per organization (5c review C5c-04): bumping the
 * organization's version inside the transaction makes concurrent creates/imports conflict,
 * so the retried transaction sees the true contact count.
 */
async function lockOrganization(deps: ContactsDeps, orgId: Types.ObjectId, session: ClientSession) {
  await deps.core.Organization.updateOne({ _id: orgId }, { $inc: { version: 1 } }, { session });
}

function orgCountry(): 'IN' {
  return 'IN';
}

async function validateCustomFields(
  deps: ContactsDeps,
  orgId: Types.ObjectId,
  values: Record<string, string | number | boolean | null> | undefined,
) {
  if (!values || Object.keys(values).length === 0) return {};
  const defs = await deps.contacts.CustomField.find({ organizationId: orgId }).lean();
  const byKey = new Map(defs.map((d) => [d.key, d]));
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(values)) {
    const def = byKey.get(key);
    if (!def)
      throw new AppError('VALIDATION_FAILED', `Unknown custom field "${key}"`, {
        fields: [`customFields.${key}`],
      });
    if (value === null || value === '') {
      out[key] = null;
      continue;
    }
    const ok =
      (def.type === 'text' && typeof value === 'string' && value.length <= 500) ||
      (def.type === 'number' && !Number.isNaN(Number(value))) ||
      (def.type === 'boolean' &&
        (typeof value === 'boolean' || value === 'true' || value === 'false')) ||
      (def.type === 'date' && !Number.isNaN(Date.parse(String(value)))) ||
      (def.type === 'select' && def.options.includes(String(value)));
    if (!ok)
      throw new AppError('VALIDATION_FAILED', `Invalid value for "${def.label}"`, {
        fields: [`customFields.${key}`],
      });
    out[key] =
      def.type === 'number'
        ? Number(value)
        : def.type === 'boolean'
          ? value === true || value === 'true'
          : value;
  }
  return out;
}

async function activeContactCount(
  deps: ContactsDeps,
  orgId: Types.ObjectId,
  session?: ClientSession,
) {
  return deps.contacts.Contact.countDocuments(
    { organizationId: orgId, erasedAt: notErased() },
    session ? { session } : {},
  );
}

/** CRM-001/002/014: create a contact (normalised phone, per-org uniqueness, quota). */
export async function createContact(deps: ContactsDeps, input: unknown) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'contacts.edit', { constraints: SUPPORT_CONSTRAINTS });
  const data = parse(contactInput, input);
  const phone = normalizePhone(data.phone, orgCountry());
  if (!phone.ok) throw new AppError('VALIDATION_FAILED', phone.reason, { fields: ['phone'] });
  const customFields = await validateCustomFields(deps, tenant.organizationId, data.customFields);
  const hash = phoneHash(deps.tokenKey, phone.e164);
  const now = deps.now();
  try {
    return await withTxn(deps.conn, async (session) => {
      await lockOrganization(deps, tenant.organizationId, session);
      if (
        (await activeContactCount(deps, tenant.organizationId, session)) >=
        (deps.contactQuota ?? DEFAULT_QUOTA)
      ) {
        throw new AppError('CONFLICT', 'Contact limit reached for your plan', { reason: 'quota' });
      }
      const suppressed = await deps.contacts.Suppression.exists({
        organizationId: tenant.organizationId,
        phoneHash: hash,
      }).session(session);
      const [doc] = await deps.contacts.Contact.create(
        [
          {
            organizationId: tenant.organizationId,
            phoneE164: phone.e164,
            phoneHash: hash,
            ...(data.name ? { name: data.name } : {}),
            ...(data.email ? { email: data.email } : {}),
            ...(data.language ? { language: data.language } : {}),
            tags: [...new Set(data.tags ?? [])],
            customFields,
            consent: suppressed
              ? ALL_OPTED_OUT
              : { marketing: 'unknown', utility: 'unknown', authentication: 'unknown' },
            createdBy: actor.userId,
          },
        ],
        { session },
      );
      await recordAudit(
        deps.core,
        ctx!,
        { action: 'contact.created', target: { kind: 'contact', id: doc!._id.toString() } },
        session,
        now,
      );
      return { contactId: doc!._id.toString(), suppressed: Boolean(suppressed) };
    });
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      const existing = await deps.contacts.Contact.findOne(
        { organizationId: tenant.organizationId, phoneE164: phone.e164 },
        { _id: 1 },
      ).lean();
      throw new AppError('CONFLICT', 'A contact with this phone number already exists', {
        reason: 'duplicate',
        existingId: existing?._id.toString() ?? '',
      });
    }
    throw err;
  }
}

const updateInput = contactInput.omit({ phone: true }).partial();

/** CRM-001: edit name, email, language, tags and custom fields (phone is immutable). */
export async function updateContact(
  deps: ContactsDeps,
  args: { contactId: string; data: unknown },
) {
  const ctx = currentContext();
  const { tenant } = assertContactAccess(ctx, 'contacts.edit');
  const data = parse(updateInput, args.data);
  const id = oid(args.contactId);
  const customFields = data.customFields
    ? await validateCustomFields(deps, tenant.organizationId, data.customFields)
    : undefined;
  const $set: Record<string, unknown> = {};
  if (data.name !== undefined) $set.name = data.name;
  if (data.email !== undefined) $set.email = data.email;
  if (data.language !== undefined) $set.language = data.language;
  if (data.tags !== undefined) $set.tags = [...new Set(data.tags)];
  if (customFields)
    for (const [k, v] of Object.entries(customFields)) $set[`customFields.${k}`] = v;
  const now = deps.now();
  await withTxn(deps.conn, async (session) => {
    const res = await deps.contacts.Contact.updateOne(
      { _id: id, organizationId: tenant.organizationId, erasedAt: notErased() },
      { $set, $inc: { version: 1 } },
      { session },
    );
    if (res.matchedCount !== 1) throw new AppError('NOT_FOUND', 'Contact not found');
    await recordAudit(
      deps.core,
      ctx!,
      {
        action: 'contact.updated',
        target: { kind: 'contact', id: args.contactId },
        diff: { fields: Object.keys($set) },
      },
      session,
      now,
    );
  });
}

export interface ContactListItem {
  id: string;
  phone: string;
  name: string;
  email: string;
  tags: string[];
  consent: Record<ConsentScope, ConsentStatus>;
  createdAt: Date;
}

const listInput = z.strictObject({
  q: z.string().trim().max(100).optional(),
  tag: z.string().trim().max(40).optional(),
  groupId: z.string().optional(),
  consentScope: z.enum(CONSENT_SCOPES).optional(),
  consentStatus: z.enum(['opted_in', 'opted_out', 'unknown']).optional(),
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

/** CRM-015: search by phone prefix, name prefix and tag with cursor pagination. */
export async function listContacts(deps: ContactsDeps, input: unknown = {}) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'contacts.view', { constraints: SUPPORT_CONSTRAINTS });
  const p = parse(listInput, input);
  const filter: Record<string, unknown> = {
    organizationId: tenant.organizationId,
    erasedAt: notErased(),
  };
  if (p.q) {
    const digits = p.q.replace(/[^\d]/g, '');
    if (/^[+\d\s()-]+$/.test(p.q) && digits.length >= 3) {
      filter.phoneE164 = trusted({ $regex: `^\\+?\\d*${escapeRegex(digits)}` });
    } else {
      filter.name = trusted({ $regex: `^${escapeRegex(p.q)}`, $options: 'i' });
    }
  }
  if (p.tag) filter.tags = p.tag;
  if (p.groupId && Types.ObjectId.isValid(p.groupId))
    filter.groupIds = new Types.ObjectId(p.groupId);
  if (p.consentScope && p.consentStatus) filter[`consent.${p.consentScope}`] = p.consentStatus;
  if (p.cursor && Types.ObjectId.isValid(p.cursor))
    filter._id = trusted({ $lt: new Types.ObjectId(p.cursor) });
  const docs = await deps.contacts.Contact.find(filter)
    .sort({ _id: -1 })
    .limit(p.limit + 1)
    .lean();
  const page = docs.slice(0, p.limit);
  return {
    items: page.map((d): ContactListItem => ({
      id: d._id.toString(),
      phone: d.phoneE164 ?? '',
      name: d.name ?? '',
      email: d.email ?? '',
      tags: d.tags,
      consent: d.consent,
      createdAt: d.createdAt,
    })),
    nextCursor: docs.length > p.limit ? page[page.length - 1]!._id.toString() : null,
  };
}

/** Contact detail with consent history (CRM-008). */
export async function getContact(deps: ContactsDeps, contactId: string) {
  const ctx = currentContext();
  const { tenant } = assertContactAccess(ctx, 'contacts.view');
  const id = oid(contactId);
  const doc = await deps.contacts.Contact.findOne({
    _id: id,
    organizationId: tenant.organizationId,
    erasedAt: notErased(),
  }).lean();
  if (!doc) throw new AppError('NOT_FOUND', 'Contact not found');
  const history = await deps.contacts.ConsentRecord.find({
    organizationId: tenant.organizationId,
    contactId: id,
  })
    .sort({ at: -1 })
    .limit(100)
    .lean();
  return {
    id: doc._id.toString(),
    phone: doc.phoneE164 ?? '',
    name: doc.name ?? '',
    email: doc.email ?? '',
    language: doc.language ?? '',
    tags: doc.tags,
    groupIds: doc.groupIds.map(String),
    customFields: doc.customFields,
    consent: doc.consent,
    createdAt: doc.createdAt,
    history: history.map((h) => ({
      scope: h.scope,
      status: h.status,
      source: h.source,
      evidenceNote: h.evidenceNote ?? '',
      actorId: h.actorId,
      at: h.at,
    })),
  };
}

const consentInput = z.strictObject({
  scopes: z.array(z.enum(CONSENT_SCOPES)).min(1),
  source: z.enum(CONSENT_SOURCES).default('manual'),
  evidenceNote: z.string().trim().max(1000).optional(),
});

async function loadForUpdate(
  deps: ContactsDeps,
  ctxTenant: RequestContext['tenant'],
  id: Types.ObjectId,
  session: ClientSession,
): Promise<ContactDoc> {
  const doc = await deps.contacts.Contact.findOne(
    { _id: id, organizationId: ctxTenant!.organizationId, erasedAt: notErased() },
    null,
    { session },
  ).lean();
  if (!doc) throw new AppError('NOT_FOUND', 'Contact not found');
  return doc;
}

/** CRM-008: record an opt-in for one or more scopes (with evidence); lifts a suppression (CRM-009 re-opt-in). */
export async function recordOptIn(deps: ContactsDeps, args: { contactId: string; data: unknown }) {
  const ctx = currentContext();
  const data = parse(consentInput, args.data);
  const { actor, tenant } = assertContactAccess(ctx, 'contacts.record_consent', {
    // Support agents: customer-stated opt-in with evidence, and only for contacts they can see
    // (conversation contacts; the inbox arrives in 5g, so none yet) — 5c review C5c-02.
    customer_stated_consent: () =>
      SUPPORT_CONSTRAINTS.contact_in_conversation() &&
      Boolean(data.evidenceNote) &&
      data.source === 'manual',
  });
  if (data.source === 'manual' && !data.evidenceNote) {
    throw new AppError('VALIDATION_FAILED', 'Describe how the customer gave consent', {
      fields: ['evidenceNote'],
    });
  }
  const id = oid(args.contactId);
  const now = deps.now();
  await withTxn(deps.conn, async (session) => {
    const doc = await loadForUpdate(deps, tenant, id, session);
    await deps.contacts.ConsentRecord.create(
      data.scopes.map((scope) => ({
        organizationId: tenant.organizationId,
        contactId: id,
        ...(doc.phoneHash ? { phoneHash: doc.phoneHash } : {}),
        scope,
        status: 'opted_in' as const,
        source: data.source,
        ...(data.evidenceNote ? { evidenceNote: data.evidenceNote } : {}),
        actorId: actor.userId,
        at: now,
      })),
      { session, ordered: true },
    );
    const $set = Object.fromEntries(data.scopes.map((s) => [`consent.${s}`, 'opted_in']));
    await deps.contacts.Contact.updateOne(
      { _id: id, organizationId: tenant.organizationId },
      { $set, $inc: { version: 1 } },
      { session },
    );
    if (doc.phoneHash) {
      const suppressed = await deps.contacts.Suppression.exists({
        organizationId: tenant.organizationId,
        phoneHash: doc.phoneHash,
      }).session(session);
      if (suppressed) {
        // CRM-009: re-opting-in a number that opted out overrides the customer's request;
        // only owners and admins may do that, with documented evidence (5c review C5c-02).
        if (tenant.role !== 'organization_owner' && tenant.role !== 'organization_admin') {
          throw new AppError(
            'FORBIDDEN',
            'This number opted out. Only an owner or admin can record a new opt-in for it.',
          );
        }
        await deps.contacts.Suppression.deleteOne(
          { organizationId: tenant.organizationId, phoneHash: doc.phoneHash },
          { session },
        );
      }
    }
    await recordAudit(
      deps.core,
      ctx!,
      {
        action: 'contact.consent_recorded',
        target: { kind: 'contact', id: args.contactId },
        diff: { scopes: data.scopes, source: data.source },
      },
      session,
      now,
    );
  });
}

/** CRM-009/010: opt-out sets every scope to opted_out and adds a hashed suppression entry. */
export async function recordOptOut(
  deps: ContactsDeps,
  args: { contactId: string; source?: ConsentSource; note?: string },
) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'contacts.record_opt_out');
  const id = oid(args.contactId);
  const now = deps.now();
  const source = args.source ?? 'manual';
  await withTxn(deps.conn, async (session) => {
    const doc = await loadForUpdate(deps, tenant, id, session);
    await deps.contacts.ConsentRecord.create(
      CONSENT_SCOPES.map((scope) => ({
        organizationId: tenant.organizationId,
        contactId: id,
        ...(doc.phoneHash ? { phoneHash: doc.phoneHash } : {}),
        scope,
        status: 'opted_out' as const,
        source,
        ...(args.note ? { evidenceNote: args.note.slice(0, 1000) } : {}),
        actorId: actor.userId,
        at: now,
      })),
      { session, ordered: true },
    );
    await deps.contacts.Contact.updateOne(
      { _id: id, organizationId: tenant.organizationId },
      { $set: { consent: ALL_OPTED_OUT }, $inc: { version: 1 } },
      { session },
    );
    if (doc.phoneHash) {
      await deps.contacts.Suppression.updateOne(
        { organizationId: tenant.organizationId, phoneHash: doc.phoneHash },
        { $setOnInsert: { reason: 'opt_out', actorId: actor.userId, at: now } },
        { upsert: true, session },
      );
    }
    await recordAudit(
      deps.core,
      ctx!,
      {
        action: 'contact.opted_out',
        target: { kind: 'contact', id: args.contactId },
        diff: { source },
      },
      session,
      now,
    );
  });
}

/** CRM-013: erase personal data now; keep the hashed suppression and minimal consent evidence. */
export async function eraseContact(deps: ContactsDeps, args: { contactId: string }) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'contacts.erase');
  const id = oid(args.contactId);
  const now = deps.now();
  await withTxn(deps.conn, async (session) => {
    const doc = await loadForUpdate(deps, tenant, id, session);
    if (doc.phoneHash) {
      await deps.contacts.Suppression.updateOne(
        { organizationId: tenant.organizationId, phoneHash: doc.phoneHash },
        { $setOnInsert: { reason: 'erasure', actorId: actor.userId, at: now } },
        { upsert: true, session },
      );
    }
    await deps.contacts.ErasureTombstone.create(
      [
        {
          organizationId: tenant.organizationId,
          contactId: id,
          ...(doc.phoneHash ? { phoneHash: doc.phoneHash } : {}),
          erasedAt: now,
          erasedBy: actor.userId,
        },
      ],
      { session },
    );
    await deps.contacts.Contact.updateOne(
      { _id: id, organizationId: tenant.organizationId },
      {
        // 5g-S01: the WhatsApp user ID goes too (a later message must not reattach to this record).
        $unset: { phoneE164: '', name: '', email: '', language: '', lastInboundAt: '', bsuid: '' },
        $set: { customFields: {}, tags: [], groupIds: [], erasedAt: now, consent: ALL_OPTED_OUT },
        $inc: { version: 1 },
      },
      { session },
    );
    // Consent records keep scope/status/source/time and the phone hash as minimal evidence;
    // free-text notes may contain personal data and are removed (5c review C5c-10). This is the
    // only update the append-only consent model allows, and only with the erasure option.
    await deps.contacts.ConsentRecord.updateMany(
      { organizationId: tenant.organizationId, contactId: id },
      { $unset: { evidenceNote: '' } },
      { session, erasure: true } as never,
    );
    // Pending import previews must not keep the erased number (PRIV-006, C5c-05).
    if (doc.phoneE164) {
      await deps.contacts.ImportJob.updateMany(
        { organizationId: tenant.organizationId, status: 'previewed' },
        { $pull: { rows: { phoneE164: doc.phoneE164 } } },
        { session },
      );
    }
    // Other stores (stored webhooks, prepared export files) are cleaned by a propagation job
    // queued in this transaction (DATA_MODEL §7, PRIV-006; 5d review 5d-03).
    if (deps.outbox) {
      // 5g-S01: always propagated (BSUID-only contacts too).
      await enqueue(
        deps.outbox,
        session,
        {
          type: 'erasure.propagate',
          organizationId: tenant.organizationId,
          dedupKey: `erasure:${args.contactId}`,
          payload: {
            organizationId: tenant.organizationId.toString(),
            ...(doc.phoneHash ? { phoneHash: doc.phoneHash } : {}),
            ...(doc.bsuid ? { bsuidHash: phoneHash(deps.tokenKey, `bsuid:${doc.bsuid}`) } : {}),
            contactId: args.contactId,
          },
        },
        now,
      );
    }
    await recordAudit(
      deps.core,
      ctx!,
      { action: 'contact.erased', target: { kind: 'contact', id: args.contactId } },
      session,
      now,
    );
  });
}

// ---- Groups, segments, custom fields --------------------------------------------------

export async function createGroup(deps: ContactsDeps, args: { name: string }) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'contacts.edit', { constraints: SUPPORT_CONSTRAINTS });
  const name = parse(z.string().trim().min(1).max(80), args.name);
  try {
    const [g] = await deps.contacts.ContactGroup.create([
      { organizationId: tenant.organizationId, name },
    ]);
    return { groupId: g!._id.toString() };
  } catch (err) {
    if (isDuplicateKeyError(err))
      throw new AppError('CONFLICT', 'A group with this name already exists');
    throw err;
  }
}

export async function listGroups(deps: ContactsDeps) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'contacts.view', { constraints: SUPPORT_CONSTRAINTS });
  const groups = await deps.contacts.ContactGroup.find({ organizationId: tenant.organizationId })
    .sort({ name: 1 })
    .lean();
  return Promise.all(
    groups.map(async (g) => ({
      id: g._id.toString(),
      name: g.name,
      count: await deps.contacts.Contact.countDocuments({
        organizationId: tenant.organizationId,
        groupIds: g._id,
        erasedAt: notErased(),
      }),
    })),
  );
}

export async function addContactsToGroup(
  deps: ContactsDeps,
  args: { groupId: string; contactIds: string[] },
) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'contacts.edit', { constraints: SUPPORT_CONSTRAINTS });
  const groupId = oid(args.groupId, 'Group');
  const group = await deps.contacts.ContactGroup.findOne({
    _id: groupId,
    organizationId: tenant.organizationId,
  }).lean();
  if (!group) throw new AppError('NOT_FOUND', 'Group not found');
  const ids = args.contactIds
    .filter((i) => Types.ObjectId.isValid(i))
    .slice(0, 1000)
    .map((i) => new Types.ObjectId(i));
  const res = await deps.contacts.Contact.updateMany(
    {
      organizationId: tenant.organizationId,
      _id: trusted({ $in: ids }),
      erasedAt: notErased(),
    },
    { $addToSet: { groupIds: groupId } },
  );
  return { added: res.modifiedCount };
}

const segmentFilterSchema = z.strictObject({
  tags: z.array(tagSchema).max(10).optional(),
  groupIds: z.array(z.string()).max(10).optional(),
  consent: z
    .strictObject({
      scope: z.enum(CONSENT_SCOPES),
      status: z.enum(['opted_in', 'opted_out', 'unknown']),
    })
    .optional(),
  createdAfter: z.iso.date().optional(),
});

/** CRM-006: AND-combined filters compiled from a validated structure (never raw user operators). */
export function compileSegment(
  orgId: Types.ObjectId,
  filter: SegmentFilter,
): Record<string, unknown> {
  const q: Record<string, unknown> = { organizationId: orgId, erasedAt: notErased() };
  if (filter.tags?.length) q.tags = trusted({ $all: filter.tags });
  if (filter.groupIds?.length) {
    q.groupIds = trusted({
      $all: filter.groupIds
        .filter((g) => Types.ObjectId.isValid(g))
        .map((g) => new Types.ObjectId(g)),
    });
  }
  if (filter.consent) q[`consent.${filter.consent.scope}`] = filter.consent.status;
  if (filter.createdAfter) q.createdAt = trusted({ $gte: new Date(filter.createdAfter) });
  return q;
}

export async function previewSegment(deps: ContactsDeps, filter: unknown) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'contacts.view', { constraints: SUPPORT_CONSTRAINTS });
  const f = parse(segmentFilterSchema, filter) as SegmentFilter;
  return {
    count: await deps.contacts.Contact.countDocuments(compileSegment(tenant.organizationId, f)),
  };
}

export async function saveSegment(deps: ContactsDeps, args: { name: string; filter: unknown }) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'contacts.edit', { constraints: SUPPORT_CONSTRAINTS });
  const name = parse(z.string().trim().min(1).max(80), args.name);
  const filter = parse(segmentFilterSchema, args.filter) as SegmentFilter;
  try {
    const [s] = await deps.contacts.Segment.create([
      { organizationId: tenant.organizationId, name, filter },
    ]);
    return { segmentId: s!._id.toString() };
  } catch (err) {
    if (isDuplicateKeyError(err))
      throw new AppError('CONFLICT', 'A segment with this name already exists');
    throw err;
  }
}

export async function listSegments(deps: ContactsDeps) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'contacts.view', { constraints: SUPPORT_CONSTRAINTS });
  const segs = await deps.contacts.Segment.find({ organizationId: tenant.organizationId })
    .sort({ name: 1 })
    .lean();
  return Promise.all(
    segs.map(async (s) => ({
      id: s._id.toString(),
      name: s.name,
      filter: s.filter,
      count: await deps.contacts.Contact.countDocuments(
        compileSegment(tenant.organizationId, s.filter),
      ),
    })),
  );
}

const customFieldInput = z.strictObject({
  key: z
    .string()
    .regex(
      /^[a-z][a-z0-9_]{0,39}$/,
      'Use lowercase letters, digits and underscores, starting with a letter',
    ),
  label: z.string().trim().min(1).max(60),
  type: z.enum(CUSTOM_FIELD_TYPES),
  options: z.array(z.string().trim().min(1).max(60)).max(50).optional(),
});

export async function createCustomField(deps: ContactsDeps, input: unknown) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'custom_fields.create');
  const data = parse(customFieldInput, input);
  if (data.type === 'select' && !data.options?.length)
    throw new AppError('VALIDATION_FAILED', 'Add at least one option', { fields: ['options'] });
  if (
    (await deps.contacts.CustomField.countDocuments({ organizationId: tenant.organizationId })) >=
    MAX_CUSTOM_FIELDS
  ) {
    throw new AppError('CONFLICT', `You can define up to ${MAX_CUSTOM_FIELDS} custom fields`);
  }
  try {
    await deps.contacts.CustomField.create([
      { organizationId: tenant.organizationId, ...data, options: data.options ?? [] },
    ]);
  } catch (err) {
    if (isDuplicateKeyError(err))
      throw new AppError('CONFLICT', 'A field with this key already exists');
    throw err;
  }
}

export async function listCustomFields(deps: ContactsDeps) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'contacts.view', { constraints: SUPPORT_CONSTRAINTS });
  const defs = await deps.contacts.CustomField.find({ organizationId: tenant.organizationId })
    .sort({ createdAt: 1 })
    .lean();
  return defs.map((d) => ({ key: d.key, label: d.label, type: d.type, options: d.options }));
}

export async function deleteCustomField(deps: ContactsDeps, args: { key: string }) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'custom_fields.delete');
  const res = await deps.contacts.CustomField.deleteOne({
    organizationId: tenant.organizationId,
    key: args.key,
  });
  if (res.deletedCount !== 1) throw new AppError('NOT_FOUND', 'Field not found');
}

// ---- Import (CRM-003/005/022) and export (CRM-004/012) -------------------------------

const IMPORT_SOURCES = ['form', 'manual', 'import'] as const;
const MAX_IMPORT_COLUMNS = 200;
const MAX_IMPORT_ROWS = 50_000;
const PREVIEW_TTL_MS = 60 * 60 * 1000; // previewed rows live 1 h (C5c-05)
const IMPORT_BATCH = 100; // contacts per transaction (+ up to 3 consent records each)
const UPLOADS_PER_HOUR = 60; // SEC-004

/** CRM-005 (5c review C5c-03): source, scope(s) and date are required; no future dates. */
const consentDeclaration = z
  .strictObject({
    scopes: z.array(z.enum(CONSENT_SCOPES)).min(1),
    source: z.enum(IMPORT_SOURCES),
    date: z.iso.date(),
    evidenceNote: z.string().trim().max(1000).optional(),
  })
  .refine((c) => c.source !== 'manual' || Boolean(c.evidenceNote), {
    message: 'Describe how consent was recorded',
    path: ['evidenceNote'],
  })
  .nullable();

const previewInput = z.strictObject({
  fileName: z.string().trim().min(1).max(200),
  csv: z.string(),
  mapping: z
    .strictObject({
      phone: z.string(),
      name: z.string().optional(),
      email: z.string().optional(),
      tags: z.string().optional(),
    })
    .optional(),
  consent: consentDeclaration.default(null),
});

function guessColumn(headers: string[], re: RegExp): string | undefined {
  return headers.find((h) => re.test(h));
}

/** Parses, validates and classifies rows; stores normalised rows (1 h) for commit. Nothing is imported yet. */
export async function previewImport(deps: ContactsDeps, input: unknown) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'contacts.import');
  const data = parse(previewInput, input);
  const now = deps.now();
  if (data.consent && new Date(data.consent.date).getTime() > now.getTime()) {
    throw new AppError('VALIDATION_FAILED', 'The consent date cannot be in the future', {
      fields: ['consent.date'],
    });
  }
  if (Buffer.byteLength(data.csv, 'utf8') > MAX_IMPORT_BYTES) {
    throw new AppError('VALIDATION_FAILED', 'The file is larger than 10 MB');
  }
  const recentUploads = await deps.contacts.ImportJob.countDocuments({
    organizationId: tenant.organizationId,
    createdBy: actor.userId,
    createdAt: trusted({ $gte: new Date(now.getTime() - 60 * 60 * 1000) }) as unknown as Date,
  });
  if (recentUploads >= UPLOADS_PER_HOUR) {
    throw new AppError('RATE_LIMITED', 'Too many uploads in the last hour. Try again later.');
  }
  const parsed = Papa.parse<Record<string, string>>(data.csv.replace(/^\uFEFF/, ''), {
    header: true,
    skipEmptyLines: 'greedy',
    preview: MAX_IMPORT_ROWS + 1,
  });
  const headers = parsed.meta.fields ?? [];
  if (headers.length === 0) throw new AppError('VALIDATION_FAILED', 'The file has no header row');
  if (headers.length > MAX_IMPORT_COLUMNS) {
    throw new AppError('VALIDATION_FAILED', `The file has more than ${MAX_IMPORT_COLUMNS} columns`);
  }
  if (parsed.data.length > MAX_IMPORT_ROWS) {
    throw new AppError('VALIDATION_FAILED', `The file has more than ${MAX_IMPORT_ROWS} rows`);
  }
  const mapping = data.mapping ?? {
    phone: guessColumn(headers, /phone|mobile|whatsapp|number|msisdn/i) ?? '',
    name: guessColumn(headers, /name/i),
    email: guessColumn(headers, /e-?mail/i),
    tags: guessColumn(headers, /^tags?$/i),
  };
  if (!mapping.phone || !headers.includes(mapping.phone)) {
    throw new AppError('VALIDATION_FAILED', 'Choose which column contains the phone number', {
      fields: ['mapping.phone'],
    });
  }
  const country = orgCountry();
  const seen = new Set<string>();
  const rows: ImportRow[] = [];
  const errors: { row: number; reason: string }[] = [];
  let duplicateInFile = 0;
  parsed.data.forEach((r, i) => {
    const rowNo = i + 2; // header is row 1
    const phone = normalizePhone(String(r[mapping.phone] ?? ''), country);
    if (!phone.ok) {
      if (errors.length < 1000) errors.push({ row: rowNo, reason: phone.reason });
      return;
    }
    if (seen.has(phone.e164)) {
      duplicateInFile++;
      return;
    }
    seen.add(phone.e164);
    const email = mapping.email ? String(r[mapping.email] ?? '').trim() : '';
    const emailOk = !email || z.email().safeParse(email).success;
    if (!emailOk && errors.length < 1000) {
      errors.push({ row: rowNo, reason: 'Email ignored: not a valid address' });
    }
    const tags =
      mapping.tags && r[mapping.tags]
        ? String(r[mapping.tags])
            .split(/[;,|]/)
            .map((t) => tagSchema.safeParse(t))
            .filter((t) => t.success)
            .map((t) => t.data)
            .slice(0, 20)
        : [];
    rows.push({
      phoneE164: phone.e164,
      ...(mapping.name && r[mapping.name]
        ? { name: String(r[mapping.name]).trim().slice(0, 200) }
        : {}),
      ...(email && emailOk ? { email: email.toLowerCase().slice(0, 254) } : {}),
      ...(tags.length ? { tags } : {}),
    });
  });
  const invalid = parsed.data.length - rows.length - duplicateInFile;
  // Existing contacts (by phone) are reported, then skipped or updated at commit.
  let existing = 0;
  for (let i = 0; i < rows.length; i += 1000) {
    const chunk = rows.slice(i, i + 1000).map((r) => r.phoneE164);
    existing += await deps.contacts.Contact.countDocuments({
      organizationId: tenant.organizationId,
      phoneE164: trusted({ $in: chunk }) as unknown as string,
    });
  }
  const remaining =
    (deps.contactQuota ?? DEFAULT_QUOTA) - (await activeContactCount(deps, tenant.organizationId));
  const overQuota = rows.length - existing > remaining;
  const counts = {
    total: parsed.data.length,
    valid: rows.length,
    invalid,
    duplicateInFile,
    existing,
    imported: 0,
    updated: 0,
    skipped: 0,
  };
  const [job] = await deps.contacts.ImportJob.create([
    {
      organizationId: tenant.organizationId,
      status: 'previewed',
      fileName: data.fileName,
      consent: data.consent
        ? {
            scopes: data.consent.scopes,
            source: data.consent.source,
            date: new Date(data.consent.date),
            ...(data.consent.evidenceNote ? { evidenceNote: data.consent.evidenceNote } : {}),
          }
        : null,
      counts,
      errors,
      // Rows are only kept when the import can proceed, and only for one hour (CRM-003, C5c-05/07).
      ...(overQuota ? {} : { rows }),
      createdBy: actor.userId,
      expiresAt: new Date(now.getTime() + PREVIEW_TTL_MS),
    },
  ]);
  return {
    jobId: job!._id.toString(),
    counts,
    errors: errors.slice(0, 20),
    mapping,
    overQuota,
    remaining,
  };
}

/**
 * Commits a previewed import (CRM-003/005/014). Each batch is one transaction that locks the
 * organization, re-checks the quota and writes the contacts *and* their consent records
 * together (5c review C5c-01/04). Rows are removed from the job on every outcome.
 */
export async function commitImport(
  deps: ContactsDeps,
  args: { jobId: string; duplicatePolicy: 'skip' | 'update' },
) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'contacts.import');
  const jobId = oid(args.jobId, 'Import');
  const job = await deps.contacts.ImportJob.findOneAndUpdate(
    {
      _id: jobId,
      organizationId: tenant.organizationId,
      status: trusted({ $in: ['previewed', 'queued'] }) as unknown as 'queued',
    },
    { $set: { status: 'running' } }, // claim once
    { new: false },
  ).lean();
  if (!job || !job.rows) throw new AppError('NOT_FOUND', 'Import not found or already processed');
  const rows = job.rows;
  const now = deps.now();
  const quota = deps.contactQuota ?? DEFAULT_QUOTA;
  const finish = async (
    status: 'completed' | 'failed',
    counts: Record<string, number>,
    failureReason?: string,
  ) => {
    await deps.contacts.ImportJob.updateOne(
      // 5d-08: only the attempt that is still running may record the outcome.
      { _id: jobId, organizationId: tenant.organizationId, status: 'running' },
      {
        $set: {
          status,
          counts,
          expiresAt: new Date(now.getTime() + IMPORT_TTL_MS),
          ...(failureReason ? { failureReason: failureReason.slice(0, 300) } : {}),
        },
        $unset: { rows: '' },
      },
    );
  };

  const consent = job.consent;
  const suppressedHashes = new Set(
    (
      await deps.contacts.Suppression.find(
        { organizationId: tenant.organizationId },
        { phoneHash: 1 },
      ).lean()
    ).map((s) => s.phoneHash),
  );
  let imported = 0;
  let updated = 0;
  let skipped = 0;
  try {
    for (let i = 0; i < rows.length; i += IMPORT_BATCH) {
      const batch = rows.slice(i, i + IMPORT_BATCH);
      const res = await withTxn(deps.conn, async (session) => {
        await lockOrganization(deps, tenant.organizationId, session);
        const existingDocs = await deps.contacts.Contact.find(
          {
            organizationId: tenant.organizationId,
            phoneE164: trusted({ $in: batch.map((r) => r.phoneE164) }),
          },
          { phoneE164: 1 },
          { session },
        ).lean();
        const existing = new Set(existingDocs.map((d) => d.phoneE164));
        const fresh = batch.filter((r) => !existing.has(r.phoneE164));
        const active = await activeContactCount(deps, tenant.organizationId, session);
        if (active + fresh.length > quota) {
          throw new AppError(
            'CONFLICT',
            `This import would exceed your contact limit of ${quota}`,
            {
              reason: 'quota',
            },
          );
        }
        const docs = fresh.map((r) => {
          const hash = phoneHash(deps.tokenKey, r.phoneE164);
          const summary = {
            marketing: 'unknown',
            utility: 'unknown',
            authentication: 'unknown',
          } as Record<ConsentScope, ConsentStatus>;
          if (suppressedHashes.has(hash)) for (const s of CONSENT_SCOPES) summary[s] = 'opted_out';
          else if (consent) for (const s of consent.scopes) summary[s] = 'opted_in';
          return {
            _id: new Types.ObjectId(),
            organizationId: tenant.organizationId,
            phoneE164: r.phoneE164,
            phoneHash: hash,
            ...(r.name ? { name: r.name } : {}),
            ...(r.email ? { email: r.email } : {}),
            tags: r.tags ?? [],
            customFields: {},
            consent: summary,
            createdBy: actor.userId,
          };
        });
        if (docs.length) await deps.contacts.Contact.insertMany(docs, { session, ordered: true });
        if (consent && docs.length) {
          const records = docs
            .filter((d) => !suppressedHashes.has(d.phoneHash))
            .flatMap((d) =>
              consent.scopes.map((scope) => ({
                organizationId: tenant.organizationId,
                contactId: d._id,
                phoneHash: d.phoneHash,
                scope,
                status: 'opted_in' as const,
                source: consent.source,
                ...(consent.evidenceNote ? { evidenceNote: consent.evidenceNote } : {}),
                actorId: actor.userId,
                at: consent.date ? new Date(consent.date) : now,
                recordedAt: now,
              })),
            );
          if (records.length) {
            await deps.contacts.ConsentRecord.insertMany(records, { session, ordered: true });
          }
        }
        let batchUpdated = 0;
        const dupRows = batch.filter((r) => existing.has(r.phoneE164));
        if (args.duplicatePolicy === 'update') {
          for (const r of dupRows) {
            const $set: Record<string, unknown> = {};
            if (r.name) $set.name = r.name;
            if (r.email) $set.email = r.email;
            const u = await deps.contacts.Contact.updateOne(
              {
                organizationId: tenant.organizationId,
                phoneE164: r.phoneE164,
                erasedAt: notErased(),
              },
              {
                $set,
                ...(r.tags?.length ? { $addToSet: { tags: { $each: r.tags } } } : {}),
                $inc: { version: 1 },
              },
              { session },
            );
            batchUpdated += u.modifiedCount;
          }
        }
        return {
          imported: docs.length,
          updated: batchUpdated,
          skipped: args.duplicatePolicy === 'update' ? 0 : dupRows.length,
        };
      });
      imported += res.imported;
      updated += res.updated;
      skipped += res.skipped;
    }
  } catch (err) {
    await finish(
      'failed',
      { ...job.counts, imported, updated, skipped },
      err instanceof AppError ? err.message : 'The import stopped because of an internal error',
    );
    throw err;
  }
  const counts = { ...job.counts, imported, updated, skipped };
  await finish('completed', counts);
  await withTxn(deps.conn, (session) =>
    recordAudit(
      deps.core,
      ctx!,
      {
        action: 'contacts.imported',
        target: { kind: 'import_job', id: args.jobId },
        diff: { imported, updated, skipped },
      },
      session,
      now,
    ),
  );
  return counts;
}

/** CRM-004/012: CSV export (formula-injection safe), permissioned and audited. */
export async function exportContactsCsv(deps: ContactsDeps): Promise<string> {
  const ctx = currentContext();
  const org = ctx?.tenant
    ? await deps.core.Organization.findById(ctx.tenant.organizationId).lean()
    : null;
  const { tenant } = assertCan(ctx, 'contacts.export', {
    constraints: { marketer_export_enabled: () => Boolean(org?.settings.marketerExportEnabled) },
  });
  // SEC-004 (5c review C5c-06): at most 10 exports per organization per hour.
  const recentExports = await deps.core.AuditLog.countDocuments({
    organizationId: tenant.organizationId,
    action: 'contacts.exported',
    at: trusted({ $gte: new Date(deps.now().getTime() - 60 * 60 * 1000) }) as unknown as Date,
  });
  if (recentExports >= 10) {
    throw new AppError('RATE_LIMITED', 'Too many exports in the last hour. Try again later.');
  }
  const total = await deps.contacts.Contact.countDocuments({
    organizationId: tenant.organizationId,
    erasedAt: notErased(),
  });
  if (total > 100_000) {
    // Never truncate silently; larger exports arrive with the async export job (CRM-012).
    throw new AppError('CONFLICT', 'This export is too large for a direct download');
  }
  const docs = await deps.contacts.Contact.find({
    organizationId: tenant.organizationId,
    erasedAt: notErased(),
  })
    .sort({ _id: 1 })
    .lean();
  const header = [
    'phone',
    'name',
    'email',
    'tags',
    'marketing',
    'utility',
    'authentication',
    'created_at',
  ];
  const lines = [header.join(',')];
  for (const d of docs) {
    lines.push(
      [
        d.phoneE164,
        d.name,
        d.email,
        d.tags.join(';'),
        d.consent.marketing,
        d.consent.utility,
        d.consent.authentication,
        d.createdAt.toISOString(),
      ]
        .map(csvSafeCell)
        .join(','),
    );
  }
  await withTxn(deps.conn, (session) =>
    recordAudit(
      deps.core,
      ctx!,
      {
        action: 'contacts.exported',
        target: { kind: 'organization', id: tenant.organizationId.toString() },
        diff: { rows: docs.length },
      },
      session,
      deps.now(),
    ),
  );
  return lines.join('\n') + '\n';
}

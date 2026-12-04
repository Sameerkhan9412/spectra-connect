import { isDuplicateKeyError, trusted } from '@spectra/database';
import { assertFeature, featureEnabled } from '../admin/flags';
import { AppError } from '@spectra/shared-types';
import {
  metaInboundTextPayload,
  signMetaBody,
  type NormalizedEvent,
  type SendResult,
} from '@spectra/whatsapp';
import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { recordAudit } from '../audit';
import { decide } from '../authz/matrix';
import { assertCan } from '../authz/policy';
import { priceFromVersion, resolvePricingVersion } from '../billing/pricing';
import {
  applyLineOutcomeInTxn,
  DELIVERY_WAIT_MS,
  reserveSingleInTxn,
} from '../billing/reservations';
import { findLiveSubscription, subscriptionView } from '../billing/subscriptions';
import { balancesOf, big, isLedgerReplay, moneyTxn } from '../billing/wallet';
import {
  consentScope,
  exclusionFor,
  marketOf,
  suppressedHashes,
  variableCount,
} from '../campaigns/audience';
import type { CampaignDeps } from '../campaigns/deps';
import { emitMockStatusesFor } from '../campaigns/engine';
import type { MessageDoc } from '../campaigns/models';
import type { ContactDoc } from '../contacts/models';
import { phoneHash } from '../contacts/phone';
import {
  currentContext,
  runWithContext,
  systemTenantContext,
  type RequestContext,
} from '../context';
import { enqueue, PermanentJobError } from '../jobs/outbox';
import { openCase } from '../billing/cases';
import { ingestMetaWebhook } from '../whatsapp/webhooks';
import type { WhatsAppDeps } from '../whatsapp/service';
import type { ConversationDoc, InboxModels } from './models';
import { providerAccountRef } from '../whatsapp/account-ref';

/**
 * Shared inbox (INBOX-001…010, MSG-001/006/009, BILL-029, CRM-016). Threads are the messages of
 * one contact on one number (campaign, inbox and inbound messages alike); conversations hold the
 * list metadata, window and assignment.
 */

export interface InboxDeps {
  c: CampaignDeps;
  inbox: InboxModels;
  /** Used only by the mock "simulate a customer message" helper. */
  wa?: WhatsAppDeps;
  /** 5g-S11: simulation is allowed only in development and test environments. */
  allowSimulation?: boolean;
}

export const SERVICE_WINDOW_MS = 24 * 3600 * 1000; // MSG-001, PROVIDER_FACTS M1 (configuration)
/** Below the outbox's dead-letter limit (8): the last retryable attempt fails and releases. */
const MAX_SEND_ATTEMPTS = 7;
const PAGE = 30;

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw new AppError('VALIDATION_FAILED', 'Invalid input', {
      fields: r.error.issues.map((i) => i.path.join('.')),
    });
  }
  return r.data;
}
const oid = z.string().refine((v) => Types.ObjectId.isValid(v), 'invalid id');

export function windowState(conv: Pick<ConversationDoc, 'lastInboundAt'> | null, now: Date) {
  const last = conv?.lastInboundAt;
  const expiresAt = last ? new Date(last.getTime() + SERVICE_WINDOW_MS) : null;
  return { open: !!expiresAt && expiresAt > now, expiresAt };
}

/** Realtime event in the caller's transaction (ADR-005): IDs only. */
export async function publishInTxn(
  deps: InboxDeps,
  session: ClientSession | null,
  organizationId: Types.ObjectId,
  event: { kind: string; conversationId?: Types.ObjectId | undefined; messageId?: Types.ObjectId },
) {
  await deps.inbox.RealtimeEvent.create(
    [
      {
        organizationId,
        kind: event.kind,
        ...(event.conversationId ? { conversationId: event.conversationId } : {}),
        ...(event.messageId ? { messageId: event.messageId } : {}),
        at: deps.c.now(),
      },
    ],
    session ? { session } : {},
  );
}

// ---------------------------------------------------------------- inbound (MSG-006, CRM-016)

/**
 * Stores one inbound message inside the webhook-effect transaction. The contact is matched on
 * BSUID first, then phone, and identities are merged when both appear (audited); unknown senders
 * become new contacts. A new inbound message reopens a resolved conversation (INBOX-009).
 */
export async function applyInboundMessageInTxn(
  deps: InboxDeps,
  session: ClientSession,
  ctx: RequestContext,
  mapping: { organizationId: Types.ObjectId; numberId: Types.ObjectId },
  change: Extract<NormalizedEvent, { kind: 'inbound_message' }>,
): Promise<'applied' | 'duplicate' | 'ignored'> {
  const org = mapping.organizationId;
  const C = deps.c.contacts.contacts.Contact;
  const phone = change.from ? `+${change.from.replace(/\D/g, '')}` : undefined;
  if (!phone && !change.bsuid) return 'ignored';
  const now = deps.c.now();
  const existing = await deps.c.campaigns.Message.findOne(
    {
      organizationId: org,
      provider: deps.c.providerName,
      providerMessageId: change.providerMessageId,
    },
    { _id: 1 },
    { session },
  ).lean();
  if (existing) return 'duplicate';
  let contact: ContactDoc | null = null;
  if (change.bsuid) {
    contact = await C.findOne({ organizationId: org, bsuid: change.bsuid }, null, {
      session,
    }).lean();
  }
  if (!contact && phone) {
    contact = await C.findOne({ organizationId: org, phoneE164: phone }, null, { session }).lean();
  }
  const hash = phone ? phoneHash(deps.c.contacts.tokenKey, phone) : undefined;
  if (!contact) {
    const [created] = await C.create(
      [
        {
          organizationId: org,
          ...(phone ? { phoneE164: phone, phoneHash: hash } : {}),
          ...(change.bsuid ? { bsuid: change.bsuid } : {}),
          ...(change.profileName ? { name: change.profileName.slice(0, 200) } : {}),
          customFields: {},
          tags: [],
          groupIds: [],
          consent: { marketing: 'unknown', utility: 'unknown', authentication: 'unknown' },
          createdBy: 'system:inbound',
        } as Partial<ContactDoc>,
      ],
      { session },
    );
    contact = created!.toObject();
  } else {
    const merge: Record<string, unknown> = {};
    if (change.bsuid && !contact.bsuid) merge.bsuid = change.bsuid;
    if (phone && !contact.phoneE164 && !contact.erasedAt) {
      // 5g-S02: another contact already has this phone (e.g. imported earlier): never write a
      // conflicting phone; record the conflict for a manual merge instead.
      const twin = await C.findOne(
        { organizationId: org, phoneE164: phone },
        { _id: 1 },
        { session },
      ).lean();
      if (twin) {
        await recordAudit(
          deps.c.core,
          ctx,
          {
            action: 'contact.identity_conflict',
            target: { kind: 'contact', id: contact._id.toString() },
            diff: { otherContactId: twin._id.toString() },
          },
          session,
          now,
        );
      } else {
        merge.phoneE164 = phone;
        merge.phoneHash = hash;
      }
    }
    if (Object.keys(merge).length) {
      await C.updateOne(
        { _id: contact._id, organizationId: org },
        { $set: merge, $inc: { version: 1 } },
        { session },
      );
      await recordAudit(
        deps.c.core,
        ctx,
        {
          action: 'contact.identity_merged',
          target: { kind: 'contact', id: contact._id.toString() },
          diff: { added: Object.keys(merge).filter((k) => k !== 'phoneHash') },
        },
        session,
        now,
      );
    }
  }
  const who: ContactDoc = contact;
  const at = change.timestamp;
  await C.updateOne(
    {
      _id: who._id,
      organizationId: org,
      $or: [
        { lastInboundAt: trusted({ $exists: false }) },
        { lastInboundAt: trusted({ $lt: at }) },
      ],
    },
    { $set: { lastInboundAt: at } },
    { session },
  );
  const body = (change.text ?? change.summary ?? '').slice(0, 4096);
  const type =
    (
      [
        'text',
        'image',
        'video',
        'document',
        'audio',
        'sticker',
        'interactive',
        'button',
        'reaction',
        'location',
      ] as const
    ).find((t) => t === change.messageType) ?? 'unsupported';
  const preview = body || (type === 'unsupported' ? 'Unsupported message' : `[${type}]`);
  // Conversation upsert (one per contact per number).
  let conv = await deps.inbox.Conversation.findOne(
    { organizationId: org, numberId: mapping.numberId, contactId: who._id },
    null,
    { session },
  ).lean();
  if (!conv) {
    const [c] = await deps.inbox.Conversation.create(
      [
        {
          organizationId: org,
          numberId: mapping.numberId,
          contactId: who._id,
          status: 'open',
          lastMessageAt: at,
          lastInboundAt: at,
          lastPreview: preview.slice(0, 140),
          lastDirection: 'in',
          readBy: {},
        },
      ],
      { session },
    );
    conv = c!.toObject();
  } else {
    const newer = !conv.lastMessageAt || at >= conv.lastMessageAt;
    await deps.inbox.Conversation.updateOne(
      { _id: conv._id, organizationId: org },
      {
        $set: {
          ...(conv.status === 'resolved' ? { status: 'open' } : {}),
          ...(!conv.lastInboundAt || at > conv.lastInboundAt ? { lastInboundAt: at } : {}),
          ...(newer
            ? { lastMessageAt: at, lastPreview: preview.slice(0, 140), lastDirection: 'in' }
            : {}),
        },
        $inc: { version: 1 },
      },
      { session },
    );
  }
  const [msg] = await deps.c.campaigns.Message.create(
    [
      {
        organizationId: org,
        contactId: who._id,
        numberId: mapping.numberId,
        conversationId: conv._id,
        provider: deps.c.providerName,
        recipient: {
          ...(phone ? { phoneE164: phone } : {}),
          ...(change.bsuid ? { bsuid: change.bsuid } : {}),
        },
        direction: 'in',
        type,
        ...(body ? { body } : {}),
        ...(change.mediaId ? { mediaId: change.mediaId } : {}),
        ...(change.mediaId && change.mediaFilename
          ? { media: { filename: change.mediaFilename } }
          : {}),
        params: [],
        origin: { kind: 'inbound' },
        idempotencyKey: `in:${change.providerMessageId}`,
        status: 'received',
        statusHistory: [],
        providerMessageId: change.providerMessageId,
        providerAt: at,
        dispatch: {},
      },
    ],
    { session },
  );
  if (change.mediaId) {
    // MEDIA-008: downloaded right away (provider URLs expire in minutes), then scanned.
    await enqueue(
      deps.c.outbox,
      session,
      {
        type: 'media.ingest',
        organizationId: org,
        dedupKey: `media.ingest:${msg!._id.toString()}`,
        payload: { organizationId: org.toString(), messageId: msg!._id.toString() },
      },
      now,
    );
  }
  await publishInTxn(deps, session, org, {
    kind: 'message.new',
    conversationId: conv._id,
    messageId: msg!._id,
  });
  return 'applied';
}

// ---------------------------------------------------------------- reads

const listInput = z.strictObject({
  status: z.enum(['open', 'pending', 'resolved']).default('open'),
  assignee: z.enum(['all', 'me', 'unassigned']).default('all'),
  search: z.string().trim().max(60).optional(),
  before: z.iso.datetime().optional(),
});

function maskedOrPhone(c: Pick<ContactDoc, 'phoneE164' | 'bsuid'>) {
  return c.phoneE164 ?? (c.bsuid ? 'WhatsApp user ID only' : '');
}

/** INBOX-001/007/009: conversation list with per-user unread counts and window state. */
export async function listConversations(deps: InboxDeps, input: unknown = {}) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'inbox.view');
  const f = parse(listInput, input ?? {});
  const org = tenant.organizationId;
  const filter: Record<string, unknown> = { organizationId: org, status: f.status };
  if (f.assignee === 'me') filter.assigneeId = actor.userId;
  if (f.assignee === 'unassigned') filter.assigneeId = trusted({ $exists: false });
  if (f.before) filter.lastMessageAt = trusted({ $lt: new Date(f.before) });
  if (f.search) {
    const esc = f.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const digits = f.search.replace(/\D/g, '');
    const matches = await deps.c.contacts.contacts.Contact.find(
      {
        organizationId: org,
        $or: [
          { name: trusted({ $regex: `^${esc}`, $options: 'i' }) },
          ...(digits.length >= 3 ? [{ phoneE164: trusted({ $regex: digits }) }] : []),
        ],
      },
      { _id: 1 },
    )
      .limit(200)
      .lean();
    filter.contactId = trusted({ $in: matches.map((m) => m._id) });
  }
  const convs = await deps.inbox.Conversation.find(filter)
    .sort({ lastMessageAt: -1 })
    .limit(PAGE + 1)
    .lean();
  const page = convs.slice(0, PAGE);
  const contacts = await deps.c.contacts.contacts.Contact.find(
    { organizationId: org, _id: trusted({ $in: page.map((c) => c.contactId) }) },
    { name: 1, phoneE164: 1, bsuid: 1, consent: 1, erasedAt: 1 },
  ).lean();
  const now = deps.c.now();
  const rows = await Promise.all(
    page.map(async (cv) => {
      const contact = contacts.find((c) => c._id.equals(cv.contactId));
      const readAt = cv.readBy?.[actor.userId];
      const unread = await deps.c.campaigns.Message.countDocuments({
        organizationId: org,
        conversationId: cv._id,
        direction: 'in',
        // The customer's message time (provider timestamp), compared with the read mark.
        ...(readAt ? { providerAt: trusted({ $gt: new Date(readAt) }) } : {}),
      });
      const w = windowState(cv, now);
      return {
        id: cv._id.toString(),
        contactName: contact?.name ?? null,
        contactLabel: contact ? maskedOrPhone(contact) : '',
        preview: cv.lastPreview ?? '',
        lastDirection: cv.lastDirection ?? null,
        lastMessageAt: cv.lastMessageAt.toISOString(),
        unread,
        status: cv.status,
        assigneeId: cv.assigneeId ?? null,
        windowOpen: w.open,
        windowExpiresAt: w.expiresAt?.toISOString() ?? null,
      };
    }),
  );
  return {
    conversations: rows,
    nextBefore: convs.length > PAGE ? page[page.length - 1]!.lastMessageAt.toISOString() : null,
  };
}

async function loadConversation(deps: InboxDeps, org: Types.ObjectId, id: string) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'Conversation not found');
  const cv = await deps.inbox.Conversation.findOne({
    _id: new Types.ObjectId(id),
    organizationId: org,
  }).lean();
  if (!cv) throw new AppError('NOT_FOUND', 'Conversation not found');
  return cv;
}

/** Why sending is not possible right now (UX 5.4 disabled reasons), or null. */
async function sendBlocker(
  deps: InboxDeps,
  org: Types.ObjectId,
  numberId: Types.ObjectId,
  contact: ContactDoc | null,
) {
  const o = await deps.c.core.Organization.findById(org, { status: 1 }).lean();
  if (o?.status !== 'active')
    return { reason: 'org_suspended', message: 'The organization is suspended.' };
  const sub = await findLiveSubscription(deps.c.billing, org);
  if (!sub || !subscriptionView(sub, deps.c.now()).sendingAllowed)
    return { reason: 'subscription_inactive', message: 'The subscription does not allow sending.' };
  const wallet = await deps.c.billing.billing.Wallet.findOne({ organizationId: org }).lean();
  if (!wallet || wallet.reservationsBlocked)
    return {
      reason: 'subscription_inactive',
      message: 'Sending is blocked for this organization.',
    };
  if (big(wallet.outstanding) > 0n)
    return { reason: 'outstanding_balance', message: 'An amount is owed. Recharge to clear it.' };
  const number = await deps.c.wa.WhatsAppNumber.findOne({
    _id: numberId,
    organizationId: org,
  }).lean();
  if (!number || number.status !== 'connected')
    return {
      reason: 'number_unavailable',
      message: 'The WhatsApp number is disconnected or restricted.',
    };
  if (!contact || contact.erasedAt)
    return { reason: 'erased', message: 'This contact was erased.' };
  return null;
}

/** Price for one message of `category` to this contact (estimate shown before sending). */
async function priceFor(
  deps: InboxDeps,
  org: Types.ObjectId,
  contact: ContactDoc,
  category: string,
) {
  const sub = await findLiveSubscription(deps.c.billing, org);
  const v = await resolvePricingVersion(deps.c.billing, {
    organizationId: org,
    ...(sub ? { planCode: sub.planCode } : {}),
    at: deps.c.now(),
  });
  if (!v) return null;
  try {
    return priceFromVersion(v, category, contact.phoneE164 ? marketOf(contact.phoneE164) : 'OTHER');
  } catch {
    return null;
  }
}

/** INBOX-003/005/008/010 + MSG-001: one conversation with its thread, notes, window and options. */
export async function getConversation(deps: InboxDeps, id: string) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'inbox.view');
  const org = tenant.organizationId;
  const cv = await loadConversation(deps, org, id);
  const contact = await deps.c.contacts.contacts.Contact.findOne({
    _id: cv.contactId,
    organizationId: org,
  }).lean();
  const messages = await deps.c.campaigns.Message.find({
    organizationId: org,
    contactId: cv.contactId,
    numberId: cv.numberId,
  })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  const notes = await deps.inbox.InboxNote.find({ organizationId: org, conversationId: cv._id })
    .sort({ createdAt: 1 })
    .limit(200)
    .lean();
  const mediaIds = messages.flatMap((m) => (m.media?.assetId ? [m.media.assetId.toString()] : []));
  const mediaStatuses = deps.c.media
    ? await deps.c.media.statuses(org, mediaIds)
    : new Map<string, string>();
  const now = deps.c.now();
  // Read mark (INBOX-009).
  await deps.inbox.Conversation.updateOne(
    { _id: cv._id, organizationId: org },
    { $set: { [`readBy.${actor.userId}`]: now } },
  );
  const w = windowState(cv, now);
  const blocker = await sendBlocker(deps, org, cv.numberId, contact);
  const servicePrice = contact ? await priceFor(deps, org, contact, 'service') : null;
  const wallet = await deps.c.billing.billing.Wallet.findOne({ organizationId: org }).lean();
  const canReply = decide(tenant.role, 'inbox.reply').kind !== 'deny';
  const optedOut =
    !!contact &&
    (['marketing', 'utility', 'authentication'] as const).some(
      (s) => contact.consent?.[s] === 'opted_out',
    );
  return {
    id: cv._id.toString(),
    status: cv.status,
    assigneeId: cv.assigneeId ?? null,
    contact: contact
      ? {
          id: contact._id.toString(),
          name: contact.name ?? null,
          label: maskedOrPhone(contact),
          bsuidOnly: !contact.phoneE164 && !!contact.bsuid,
          consent: contact.consent,
          tags: contact.tags,
          optedOut,
        }
      : null,
    window: { open: w.open, expiresAt: w.expiresAt?.toISOString() ?? null },
    messages: messages.reverse().map((m) => {
      const v = messageView(m);
      const st = v.media?.assetId ? mediaStatuses.get(v.media.assetId) : undefined;
      return v.media ? { ...v, media: { ...v.media, status: st ?? null } } : v;
    }),
    notes: notes.map((n) => ({
      id: n._id.toString(),
      body: n.body,
      authorId: n.authorId,
      at: n.createdAt.toISOString(),
    })),
    lastOutboundBy: cv.lastOutboundBy?.userId
      ? { userId: cv.lastOutboundBy.userId, at: cv.lastOutboundBy.at.toISOString() }
      : null,
    send: {
      canReply,
      blocker: blocker?.message ?? null,
      replyEstimatePaise: servicePrice?.pricePaise.toString() ?? null,
      availablePaise: wallet ? balancesOf(wallet).available.toString() : '0',
    },
    can: {
      reply: canReply,
      assignOthers: decide(tenant.role, 'inbox.assign_others').kind === 'allow',
      notes: decide(tenant.role, 'inbox.notes_resolve').kind !== 'deny',
    },
  };
}

function messageView(m: MessageDoc): {
  id: string;
  direction: 'in' | 'out';
  type: string;
  body: string;
  status: string;
  at: string;
  origin: string;
  authorId: string | null;
  error: string | null;
  templateName: string | null;
  media: {
    assetId: string | null;
    kind: string;
    filename: string | null;
    error: string | null;
    status?: string | null;
  } | null;
} {
  return {
    id: m._id.toString(),
    direction: m.direction,
    type: m.type,
    body: m.type === 'template' ? templateText(m) : (m.body ?? ''),
    status: m.status,
    at: (m.providerAt ?? m.createdAt).toISOString(),
    origin: m.origin.kind,
    authorId: m.origin.userId ?? null,
    error: m.error?.code ?? null,
    templateName: m.templateRef?.name ?? null,
    media:
      m.media || m.mediaId
        ? {
            assetId: m.media?.assetId?.toString() ?? null,
            kind: m.media?.kind ?? m.type,
            filename: m.media?.filename ?? null,
            error: m.media?.error ?? null,
          }
        : null,
  };
}

function templateText(m: MessageDoc) {
  return `[${m.templateRef?.name ?? 'template'}] ${m.params.join(' · ')}`.trim();
}
export type ConversationView = Awaited<ReturnType<typeof getConversation>>;

// ---------------------------------------------------------------- sends (MSG-001/007/008/009, BILL-029)

const replyInput = z
  .strictObject({
    conversationId: oid,
    /** The text, or the caption of an attachment (WhatsApp captions: 1,024 characters). */
    text: z.string().trim().max(4096).default(''),
    mediaAssetId: oid.optional(),
    clientRequestKey: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  })
  .refine((r) => r.text.length > 0 || !!r.mediaAssetId, 'Type a message or attach a file')
  .refine(
    (r) => !r.mediaAssetId || r.text.length <= 1024,
    'Captions can be up to 1,024 characters',
  );

/** Queues the message, its own reservation and the send job in one transaction (T3). */
async function queueSend(
  deps: InboxDeps,
  ctx: RequestContext,
  a: {
    org: Types.ObjectId;
    conv: ConversationDoc;
    contact: ContactDoc;
    category: string;
    type: 'text' | 'template' | 'image' | 'video' | 'audio' | 'document';
    body?: string;
    media?: { assetId: Types.ObjectId; kind: string; filename: string };
    template?: { id: Types.ObjectId; name: string; language: string; category: string };
    params?: string[];
    key: string;
    originKind: 'inbox' | 'single';
    userId: string;
  },
) {
  const now = deps.c.now();
  // 5g-B02/S09: the key depends only on the user and their request, never on conversation state.
  const idempotencyKey = `send:${a.userId}:${a.key}`;
  // 5g-B01: plan-scoped prices apply, exactly as in the estimate shown to the user.
  const sub = await findLiveSubscription(deps.c.billing, a.org);
  const prior = await deps.c.campaigns.Message.findOne({
    organizationId: a.org,
    idempotencyKey,
  }).lean();
  if (prior) return { messageId: prior._id.toString(), duplicate: true }; // MSG-007 / INBOX-010
  const id = new Types.ObjectId();
  try {
    await moneyTxn(deps.c.billing, async (session) => {
      const reserved = await reserveSingleInTxn(deps.c.billing, session, ctx, {
        organizationId: a.org,
        ref: { kind: 'message', id: id.toString() },
        category: a.category,
        market: a.contact.phoneE164 ? marketOf(a.contact.phoneE164) : 'OTHER',
        idempotencyKey: `msg:${id.toString()}`,
        ...(sub ? { planCode: sub.planCode } : {}),
      });
      const res = await deps.c.billing.billing.Reservation.findOne(
        { _id: reserved.reservationId, organizationId: a.org },
        { line: 1 },
        { session },
      ).lean();
      const preview =
        a.type === 'template'
          ? `[${a.template!.name}]`
          : a.media
            ? `📎 ${a.body || a.media.filename}`
            : a.body!;
      await deps.c.campaigns.Message.create(
        [
          {
            _id: id,
            organizationId: a.org,
            contactId: a.contact._id,
            numberId: a.conv.numberId,
            conversationId: a.conv._id,
            provider: deps.c.providerName,
            recipient: {
              ...(a.contact.phoneE164 ? { phoneE164: a.contact.phoneE164 } : {}),
              ...(a.contact.bsuid ? { bsuid: a.contact.bsuid } : {}),
            },
            direction: 'out',
            type: a.type,
            ...(a.body ? { body: a.body } : {}),
            ...(a.template ? { templateRef: a.template } : {}),
            ...(a.media ? { media: a.media } : {}),
            params: a.params ?? [],
            origin: { kind: a.originKind, userId: a.userId },
            idempotencyKey,
            status: 'queued',
            statusHistory: [{ status: 'queued', at: now }],
            billing: {
              pricingVersionId: res!.line!.pricingVersionId,
              category: a.category,
              market: res!.line!.market,
              pricePaise: reserved.pricePaise,
              settlementState: 'none',
              reservationId: reserved.reservationId,
            },
            dispatch: { callbackData: id.toString() },
          },
        ],
        { session },
      );
      await deps.inbox.Conversation.updateOne(
        { _id: a.conv._id, organizationId: a.org },
        {
          $set: {
            lastMessageAt: now,
            lastPreview: preview.slice(0, 140),
            lastDirection: 'out',
            lastOutboundBy: { userId: a.userId, at: now },
            ...(a.conv.status === 'resolved' ? { status: 'open' } : {}),
          },
          $inc: { version: 1 },
        },
        { session },
      );
      await enqueue(
        deps.c.outbox,
        session,
        {
          type: 'inbox.send',
          organizationId: a.org,
          dedupKey: `inbox-send:${id.toString()}`,
          payload: { organizationId: a.org.toString(), messageId: id.toString() },
        },
        now,
      );
      await publishInTxn(deps, session, a.org, {
        kind: 'message.new',
        conversationId: a.conv._id,
        messageId: id,
      });
    });
  } catch (err) {
    if (isDuplicateKeyError(err) && !isLedgerReplay(err)) {
      const again = await deps.c.campaigns.Message.findOne({
        organizationId: a.org,
        idempotencyKey,
      }).lean();
      if (again) return { messageId: again._id.toString(), duplicate: true };
    }
    throw err;
  }
  return { messageId: id.toString(), duplicate: false };
}

/** INBOX-003 / MSG-001: free-form reply, only while the service window is open. */
export async function sendReply(deps: InboxDeps, input: unknown) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'inbox.reply');
  const d = parse(replyInput, input);
  const org = tenant.organizationId;
  await assertFeature(
    deps.c.conn,
    'inbox_replies',
    org,
    (await findLiveSubscription(deps.c.billing, org))?.planCode,
  );
  const conv = await loadConversation(deps, org, d.conversationId);
  if (!windowState(conv, deps.c.now()).open) {
    throw new AppError(
      'OUTSIDE_SERVICE_WINDOW',
      'The 24-hour window is closed. Send an approved template instead.',
    );
  }
  const contact = await deps.c.contacts.contacts.Contact.findOne({
    _id: conv.contactId,
    organizationId: org,
  }).lean();
  const blocker = await sendBlocker(deps, org, conv.numberId, contact);
  if (blocker)
    throw new AppError(
      blocker.reason === 'outstanding_balance'
        ? 'OUTSTANDING_BALANCE'
        : blocker.reason === 'subscription_inactive'
          ? 'SUBSCRIPTION_INACTIVE'
          : blocker.reason === 'number_unavailable'
            ? 'NUMBER_RESTRICTED'
            : 'CONFLICT',
      blocker.message,
    );
  // 5h: only scanned, available files; support agents attach conversation files only.
  let media: { assetId: Types.ObjectId; kind: string; filename: string } | undefined;
  if (d.mediaAssetId) {
    const a = await deps.c.media?.sendable(org, d.mediaAssetId, {
      categories:
        ctx!.tenant?.role === 'support_agent' ? ['attachment'] : ['attachment', 'library'],
    });
    if (!a) throw new AppError('CONFLICT', 'This file is not ready to send');
    media = {
      assetId: new Types.ObjectId(d.mediaAssetId),
      kind: a.kind,
      filename: `${a.originalName.replace(/\.[a-z0-9]{1,5}$/i, '')}.${a.ext}`,
    };
  }
  // 5h-B07: WhatsApp audio messages carry no caption [VERIFY]; the text goes separately.
  if (media?.kind === 'audio' && d.text) {
    throw new AppError(
      'VALIDATION_FAILED',
      'Audio files are sent without text. Send the text separately.',
    );
  }
  // BR-007: replies inside a window the contact opened stay allowed even after an opt-out.
  return queueSend(deps, ctx!, {
    org,
    conv,
    contact: contact!,
    category: 'service',
    type: media ? (media.kind as 'image') : 'text',
    ...(media ? { media } : {}),
    body: d.text,
    key: d.clientRequestKey,
    originKind: 'inbox',
    userId: actor.userId,
  });
}

/** Template options for a contact, each allowed or disabled with the reason (§4.1, INBOX-008). */
export async function templateOptions(deps: InboxDeps, contactId: string) {
  const ctx = currentContext();
  const tenant = ctx?.tenant;
  if (!tenant) throw new AppError('UNAUTHENTICATED', 'Sign in required');
  const org = tenant.organizationId;
  const contact = await loadContactForSend(deps, ctx, contactId);
  const templates = await deps.c.wa.Template.find({ organizationId: org, status: 'approved' })
    .sort({ name: 1 })
    .lean();
  const suppressed = await suppressedHashes(deps.c, org, [contact]);
  const wallet = await deps.c.billing.billing.Wallet.findOne({ organizationId: org }).lean();
  return {
    availablePaise: wallet ? balancesOf(wallet).available.toString() : '0',
    templates: await Promise.all(
      templates.map(async (t) => {
        const category = t.providerCategory ?? t.category;
        let reason: string | null = null;
        if (category === 'authentication')
          reason = 'Authentication templates are sent through the OTP API (Release 2)';
        else {
          const ex = consentReason(
            contact,
            !!contact.phoneHash && suppressed.has(contact.phoneHash),
            category,
          );
          if (ex === 'opted_out')
            reason = `This contact opted out of ${consentScope(category)} messages`;
          else if (ex === 'suppressed') reason = 'This contact is suppressed';
          else if (ex === 'no_consent') reason = `No ${consentScope(category)} consent recorded`;
          else if (ex === 'erased') reason = 'This contact was erased';
          else if (ex === 'no_phone') reason = 'Templates need a phone number for this contact';
          else if (ex) reason = 'This contact cannot receive templates';
        }
        const price = await priceFor(deps, org, contact, category);
        if (!reason && !price) reason = 'No price is configured for this message type';
        return {
          id: t._id.toString(),
          name: t.name,
          language: t.language,
          category,
          body: t.definition.body,
          variables: variableCount(t.definition.body),
          pricePaise: price?.pricePaise.toString() ?? null,
          allowed: !reason,
          reason,
        };
      }),
    ),
  };
}

/** BR-028 §4.1 for one contact that may be BSUID-only (no phone validity check). */
function consentReason(contact: ContactDoc, suppressed: boolean, category: string) {
  if (contact.erasedAt) return 'erased';
  // 5g-S03: opt-out signals are tied to phone numbers today, so business-initiated templates
  // need a phone (BSUID-only contacts can still get replies inside a window they opened).
  if (!contact.phoneE164) return 'no_phone';
  return exclusionFor(contact, suppressed, category);
}

async function loadContactForSend(deps: InboxDeps, ctx: RequestContext, contactId: string) {
  const org = ctx.tenant!.organizationId;
  if (!Types.ObjectId.isValid(contactId)) throw new AppError('NOT_FOUND', 'Contact not found');
  const id = new Types.ObjectId(contactId);
  // MSG-009: support agents only for contacts in conversations (PERMISSION_MATRIX, CR-005).
  const inConversation = !!(await deps.inbox.Conversation.exists({
    organizationId: org,
    contactId: id,
  }));
  const role = ctx.tenant!.role;
  const viaInbox = decide(role, 'inbox.reply').kind !== 'deny';
  if (!viaInbox || !inConversation) {
    assertCan(ctx, 'messages.send_single', {
      constraints: { contact_in_conversation: () => inConversation },
    });
  } else {
    assertCan(ctx, 'inbox.reply');
  }
  const contact = await deps.c.contacts.contacts.Contact.findOne({
    _id: id,
    organizationId: org,
  }).lean();
  if (!contact) throw new AppError('NOT_FOUND', 'Contact not found');
  return contact;
}

const templateSendInput = z.strictObject({
  contactId: oid,
  numberId: oid.optional(),
  templateId: oid,
  params: z.array(z.string().trim().min(1).max(1024)).max(20),
  clientRequestKey: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
});

/** MSG-009 / INBOX-003: an approved template to one contact; opens or creates the conversation. */
export async function sendTemplate(deps: InboxDeps, input: unknown) {
  const ctx = currentContext();
  const d = parse(templateSendInput, input);
  const contact = await loadContactForSend(deps, ctx!, d.contactId);
  await assertFeature(
    deps.c.conn,
    'inbox_replies',
    ctx!.tenant!.organizationId,
    (await findLiveSubscription(deps.c.billing, ctx!.tenant!.organizationId))?.planCode,
  );
  const { actor, tenant } = {
    actor: ctx!.actor as Extract<RequestContext['actor'], { kind: 'user' }>,
    tenant: ctx!.tenant!,
  };
  const org = tenant.organizationId;
  const template = await deps.c.wa.Template.findOne({
    _id: new Types.ObjectId(d.templateId),
    organizationId: org,
  }).lean();
  if (!template || template.status !== 'approved')
    throw new AppError('TEMPLATE_NOT_APPROVED', 'Choose an approved template');
  const category = template.providerCategory ?? template.category;
  if (category === 'authentication') {
    throw new AppError(
      'FORBIDDEN',
      'Authentication templates are sent through the OTP API (Release 2)',
    );
  }
  if (variableCount(template.definition.body) !== d.params.length) {
    throw new AppError('VALIDATION_FAILED', 'Fill in every variable', { fields: ['params'] });
  }
  const suppressed = await suppressedHashes(deps.c, org, [contact]);
  const ex = consentReason(
    contact,
    !!contact.phoneHash && suppressed.has(contact.phoneHash),
    category,
  );
  if (ex === 'opted_out' || ex === 'suppressed')
    throw new AppError('CONTACT_OPTED_OUT', 'This contact opted out of these messages');
  if (ex === 'no_phone')
    throw new AppError('CONSENT_MISSING', 'Templates need a phone number for this contact');
  if (ex)
    throw new AppError(
      'CONSENT_MISSING',
      `No ${consentScope(category)} consent recorded for this contact`,
    );
  // Number: the given one, the conversation's, or the organization's connected number.
  let numberId = d.numberId ? new Types.ObjectId(d.numberId) : null;
  if (!numberId) {
    const existing = await deps.inbox.Conversation.findOne({
      organizationId: org,
      contactId: contact._id,
    })
      .sort({ lastMessageAt: -1 })
      .lean();
    numberId = existing?.numberId ?? null;
  }
  if (!numberId) {
    const n = await deps.c.wa.WhatsAppNumber.findOne({
      organizationId: org,
      status: 'connected',
    }).lean();
    if (!n) throw new AppError('NUMBER_RESTRICTED', 'Connect a WhatsApp number first');
    numberId = n._id;
  }
  const blocker = await sendBlocker(deps, org, numberId, contact);
  if (blocker) throw new AppError('CONFLICT', blocker.message, { reason: blocker.reason });
  const conv = await ensureConversation(deps, org, numberId, contact._id);
  return queueSend(deps, ctx!, {
    org,
    conv,
    contact,
    category,
    type: 'template',
    template: { id: template._id, name: template.name, language: template.language, category },
    params: d.params,
    key: d.clientRequestKey,
    originKind: conv.lastInboundAt ? 'inbox' : 'single',
    userId: actor.userId,
  });
}

async function ensureConversation(
  deps: InboxDeps,
  org: Types.ObjectId,
  numberId: Types.ObjectId,
  contactId: Types.ObjectId,
) {
  const found = await deps.inbox.Conversation.findOne({
    organizationId: org,
    numberId,
    contactId,
  }).lean();
  if (found) return found;
  try {
    const [c] = await deps.inbox.Conversation.create([
      {
        organizationId: org,
        numberId,
        contactId,
        status: 'open',
        lastMessageAt: deps.c.now(),
        readBy: {},
      },
    ]);
    return c!.toObject();
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    return (await deps.inbox.Conversation.findOne({
      organizationId: org,
      numberId,
      contactId,
    }).lean())!;
  }
}

/**
 * Worker: sends one queued inbox/single message (MSG-005/007/008). The attempt is claimed
 * atomically before the provider call; ambiguous outcomes are never resent.
 */
export async function runSingleSend(
  deps: InboxDeps,
  org: Types.ObjectId,
  messageId: string,
  correlationId: string,
  attempt = 1,
) {
  if (!Types.ObjectId.isValid(messageId)) throw new PermanentJobError('bad message id');
  const ctx = systemTenantContext('inbox-send', org, correlationId);
  await runWithContext(ctx, async () => {
    const msg = await deps.c.campaigns.Message.findOne({
      _id: new Types.ObjectId(messageId),
      organizationId: org,
    }).lean();
    if (!msg || msg.status !== 'queued' || !msg.billing?.reservationId) return;
    const resId = msg.billing.reservationId;
    if (msg.dispatch.attemptAt) {
      // A previous run reached the provider call: never resend (MSG-005).
      await markUnknown(deps, ctx, org, msg._id, resId);
      return;
    }
    const contact = await deps.c.contacts.contacts.Contact.findOne({
      _id: msg.contactId,
      organizationId: org,
    }).lean();
    const blocker = await sendBlocker(deps, org, msg.numberId, contact);
    if (blocker) {
      await failAndRelease(deps, ctx, org, msg._id, resId, `blocked:${blocker.reason}`, true);
      return;
    }
    // 5i-S07: a feature switched off after queuing stops the send (released, never sent).
    if (
      !(await featureEnabled(
        deps.c.conn,
        'inbox_replies',
        org,
        (await findLiveSubscription(deps.c.billing, org))?.planCode,
      ))
    ) {
      await failAndRelease(deps, ctx, org, msg._id, resId, 'blocked:feature_disabled', true);
      return;
    }
    // 5g-S07: consent and the service window are checked again right before sending.
    if (msg.type === 'template' && msg.templateRef) {
      const suppressed = await suppressedHashes(deps.c, org, [contact!]);
      const why = consentReason(
        contact!,
        !!contact!.phoneHash && suppressed.has(contact!.phoneHash),
        msg.templateRef.category,
      );
      if (why) {
        await failAndRelease(deps, ctx, org, msg._id, resId, `blocked:${why}`, true);
        return;
      }
    } else if (msg.conversationId) {
      const cv = await deps.inbox.Conversation.findOne({
        _id: msg.conversationId,
        organizationId: org,
      }).lean();
      if (!windowState(cv, deps.c.now()).open) {
        await failAndRelease(deps, ctx, org, msg._id, resId, 'blocked:window_closed', true);
        return;
      }
    }
    const number = (await deps.c.wa.WhatsAppNumber.findOne({
      _id: msg.numberId,
      organizationId: org,
    }).lean())!;
    const acc = await deps.c.wa.WhatsAppAccount.findOne({
      _id: number.accountId,
      organizationId: org,
    }).lean();
    const to = msg.recipient.phoneE164 ?? msg.recipient.bsuid ?? '';
    const accRef = providerAccountRef(
      deps.c.billing.box,
      deps.c.providerName,
      acc,
      number.phoneNumberId,
    );
    // 5h (MEDIA-007, TPL-005): media is uploaded to the provider before the send is claimed, so
    // an upload failure never turns into an ambiguous send.
    let mediaId: string | undefined;
    let header: { type: 'image' | 'video' | 'document'; mediaId: string } | undefined;
    try {
      if (msg.type === 'template' && msg.templateRef) {
        const tpl = await deps.c.wa.Template.findOne({
          _id: msg.templateRef.id,
          organizationId: org,
        }).lean();
        // 5h-B05: a deleted template is never sent without its header.
        if (!tpl) throw new PermanentJobError('template no longer exists');
        const h = tpl.definition.header;
        if (h && h.type !== 'text') {
          if (!h.mediaRef || !deps.c.media) throw new PermanentJobError('header media missing');
          header = {
            type: h.type,
            mediaId: await deps.c.media.providerMediaId(org, h.mediaRef, msg.numberId, accRef),
          };
        }
      } else if (msg.media?.assetId) {
        if (!deps.c.media) throw new PermanentJobError('media is not configured');
        mediaId = await deps.c.media.providerMediaId(
          org,
          msg.media.assetId.toString(),
          msg.numberId,
          accRef,
        );
      }
    } catch (err) {
      if (err instanceof PermanentJobError || attempt >= MAX_SEND_ATTEMPTS) {
        await failAndRelease(deps, ctx, org, msg._id, resId, 'media_unavailable', true);
        return;
      }
      throw err; // transient: the outbox retries
    }
    const now = deps.c.now();
    const claimed = await deps.c.campaigns.Message.updateOne(
      {
        _id: msg._id,
        organizationId: org,
        status: 'queued',
        'dispatch.attemptAt': trusted({ $exists: false }),
      },
      { $set: { 'dispatch.attemptAt': now } },
    );
    if (claimed.modifiedCount !== 1) return;
    let result: SendResult;
    try {
      result =
        msg.type === 'template' && msg.templateRef
          ? await deps.c.provider.sendTemplate(
              accRef,
              to,
              { name: msg.templateRef.name, language: msg.templateRef.language },
              msg.params,
              msg.dispatch.callbackData,
              header,
            )
          : mediaId
            ? await deps.c.provider.sendMedia(
                accRef,
                to,
                {
                  kind: (msg.media?.kind ?? 'document') as 'document',
                  mediaId,
                  ...(msg.body ? { caption: msg.body } : {}),
                  ...(msg.media?.filename ? { filename: msg.media.filename } : {}),
                },
                msg.dispatch.callbackData,
              )
            : await deps.c.provider.sendText(accRef, to, msg.body ?? '', msg.dispatch.callbackData);
    } catch {
      result = { kind: 'ambiguous', reason: 'adapter error' };
    }
    const at = deps.c.now();
    if (result.kind === 'accepted') {
      // 5g-B03/B04: the provider message ID is persisted on its own first (even if the message
      // moved on meanwhile), so status webhooks always correlate; a duplicate ID is a case, not
      // a retry loop that would turn an accepted send into "unknown".
      try {
        await deps.c.campaigns.Message.updateOne(
          { _id: msg._id, organizationId: org, providerMessageId: trusted({ $exists: false }) },
          { $set: { providerMessageId: result.providerMessageId } },
        );
      } catch (err) {
        if (!isDuplicateKeyError(err)) throw err;
        await openCase(deps.c.billing, {
          kind: 'duplicate_provider_message_id',
          dedupKey: `duplicate_provider_message_id:${msg._id.toString()}`,
          organizationId: org,
          refs: { messageId: msg._id.toString() },
          openedBy: 'inbox-send',
        });
      }
      await moneyTxn(deps.c.billing, async (session) => {
        await deps.c.campaigns.Message.updateOne(
          { _id: msg._id, organizationId: org, status: 'queued' },
          {
            $set: { status: 'submitted' },
            $push: { statusHistory: { status: 'submitted', at } },
            $inc: { version: 1 },
          },
          { session },
        );
        await deps.c.billing.billing.Reservation.updateOne(
          { _id: resId, organizationId: org, 'line.status': 'held' },
          {
            $set: { 'line.deadlineAt': new Date(at.getTime() + DELIVERY_WAIT_MS) },
            $inc: { version: 1 },
          },
          { session },
        );
        await publishInTxn(deps, session, org, {
          kind: 'message.status',
          conversationId: msg.conversationId,
          messageId: msg._id,
        });
      });
      await emitMockStatusesFor(deps.c, {
        organizationId: org,
        phoneNumberId: number.phoneNumberId,
        to,
        category: msg.billing.category,
        messageId: msg._id.toString(),
        providerMessageId: result.providerMessageId,
      });
    } else if (result.kind === 'not_accepted' && result.retryable) {
      if (attempt >= MAX_SEND_ATTEMPTS) {
        // 5g-B05: give up before the job dead-letters, so the reservation is returned now.
        await failAndRelease(deps, ctx, org, msg._id, resId, `throttled:${result.code}`);
        return;
      }
      await deps.c.campaigns.Message.updateOne(
        { _id: msg._id, organizationId: org, status: 'queued' },
        { $unset: { 'dispatch.attemptAt': '' } },
      );
      throw new Error(`provider asked to retry (${result.code})`); // outbox backoff
    } else if (result.kind === 'not_accepted') {
      await failAndRelease(deps, ctx, org, msg._id, resId, result.code);
    } else {
      await markUnknown(deps, ctx, org, msg._id, resId);
      // The mock still reports outcomes, correlated by callback data (MSG-003).
      await emitMockStatusesFor(deps.c, {
        organizationId: org,
        phoneNumberId: number.phoneNumberId,
        to,
        category: msg.billing.category,
        messageId: msg._id.toString(),
        providerMessageId: `wamid.MOCKAMB${msg._id.toString()}`,
      });
    }
  });
}

async function failAndRelease(
  deps: InboxDeps,
  ctx: RequestContext,
  org: Types.ObjectId,
  messageId: Types.ObjectId,
  resId: Types.ObjectId,
  code: string,
  /** 5h-B03: before the claim, only a message no run has claimed may be failed. */
  preClaim = false,
) {
  await moneyTxn(deps.c.billing, async (session) => {
    const m = await deps.c.campaigns.Message.findOneAndUpdate(
      {
        _id: messageId,
        organizationId: org,
        status: 'queued',
        ...(preClaim ? { 'dispatch.attemptAt': trusted({ $exists: false }) } : {}),
      },
      {
        $set: {
          status: 'failed',
          error: { class: 'send', code: code.slice(0, 40) },
          'billing.settlementState': 'released',
        },
        $push: { statusHistory: { status: 'failed', at: deps.c.now() } },
        $inc: { version: 1 },
      },
      { session },
    ).lean();
    if (!m) return;
    await applyLineOutcomeInTxn(deps.c.billing, session, ctx, org, resId, {
      kind: 'release',
      reason: 'send failed',
    });
    await publishInTxn(deps, session, org, {
      kind: 'message.status',
      conversationId: m.conversationId,
      messageId,
    });
  });
}

async function markUnknown(
  deps: InboxDeps,
  ctx: RequestContext,
  org: Types.ObjectId,
  messageId: Types.ObjectId,
  resId: Types.ObjectId,
) {
  await moneyTxn(deps.c.billing, async (session) => {
    const m = await deps.c.campaigns.Message.findOneAndUpdate(
      { _id: messageId, organizationId: org, status: 'queued' },
      {
        $set: { status: 'unknown' },
        $push: { statusHistory: { status: 'unknown', at: deps.c.now() } },
        $inc: { version: 1 },
      },
      { session },
    ).lean();
    if (!m) return;
    await applyLineOutcomeInTxn(deps.c.billing, session, ctx, org, resId, {
      kind: 'pending_reconciliation',
    });
    await publishInTxn(deps, session, org, {
      kind: 'message.status',
      conversationId: m.conversationId,
      messageId,
    });
  });
}

// ---------------------------------------------------------------- assignment, status, notes

/** INBOX-004: self-assign/unassign for agents; owners and admins assign anyone with inbox access. */
export async function assignConversation(deps: InboxDeps, input: unknown) {
  const ctx = currentContext();
  const d = parse(
    z.strictObject({ conversationId: oid, assigneeId: z.string().max(64).nullable() }),
    input,
  );
  const pre = ctx?.tenant;
  const actorId = ctx?.actor.kind === 'user' ? ctx.actor.userId : '';
  const cv0 = pre ? await loadConversation(deps, pre.organizationId, d.conversationId) : null;
  const { tenant } = assertCan(ctx, 'inbox.assign_others', {
    constraints: {
      // 5g-S08: agents take unassigned conversations or release their own, never a colleague's.
      self_assign_only: () =>
        (d.assigneeId === actorId && (!cv0?.assigneeId || cv0.assigneeId === actorId)) ||
        (d.assigneeId === null && cv0?.assigneeId === actorId),
    },
  });
  const cv = cv0!;
  if (d.assigneeId) {
    const m = await deps.c.core.Membership.findOne({
      organizationId: tenant.organizationId,
      userId: d.assigneeId,
      status: 'active',
    }).lean();
    if (!m || decide(m.role, 'inbox.view').kind === 'deny') {
      throw new AppError('VALIDATION_FAILED', 'This person cannot use the inbox', {
        fields: ['assigneeId'],
      });
    }
  }
  await moneyTxn(deps.c.billing, async (session) => {
    await deps.inbox.Conversation.updateOne(
      { _id: cv._id, organizationId: tenant.organizationId },
      d.assigneeId
        ? { $set: { assigneeId: d.assigneeId }, $inc: { version: 1 } }
        : { $unset: { assigneeId: '' }, $inc: { version: 1 } },
      { session },
    );
    await recordAudit(
      deps.c.core,
      ctx!,
      {
        action: 'conversation.assigned',
        target: { kind: 'conversation', id: cv._id.toString() },
        diff: { from: cv.assigneeId ?? null, to: d.assigneeId },
      },
      session,
      deps.c.now(),
    );
    await publishInTxn(deps, session, tenant.organizationId, {
      kind: 'conversation.updated',
      conversationId: cv._id,
    });
  });
  return { assigneeId: d.assigneeId };
}

/** INBOX-009: resolve, reopen or mark pending. */
export async function setConversationStatus(deps: InboxDeps, input: unknown) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'inbox.notes_resolve');
  const d = parse(
    z.strictObject({ conversationId: oid, status: z.enum(['open', 'pending', 'resolved']) }),
    input,
  );
  const cv = await loadConversation(deps, tenant.organizationId, d.conversationId);
  await deps.inbox.Conversation.updateOne(
    { _id: cv._id, organizationId: tenant.organizationId },
    { $set: { status: d.status }, $inc: { version: 1 } },
  );
  await publishInTxn(deps, null, tenant.organizationId, {
    kind: 'conversation.updated',
    conversationId: cv._id,
  });
  return { status: d.status };
}

/** INBOX-005: internal note (never sent to the customer). */
export async function addNote(deps: InboxDeps, input: unknown) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'inbox.notes_resolve');
  const d = parse(
    z.strictObject({ conversationId: oid, body: z.string().trim().min(1).max(2000) }),
    input,
  );
  const cv = await loadConversation(deps, tenant.organizationId, d.conversationId);
  const [n] = await deps.inbox.InboxNote.create([
    {
      organizationId: tenant.organizationId,
      conversationId: cv._id,
      body: d.body,
      authorId: actor.userId,
    },
  ]);
  await publishInTxn(deps, null, tenant.organizationId, {
    kind: 'conversation.updated',
    conversationId: cv._id,
  });
  return { id: n!._id.toString() };
}

// ---------------------------------------------------------------- quick replies (INBOX-006)

export async function listQuickReplies(deps: InboxDeps) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'inbox.view');
  const rows = await deps.inbox.QuickReply.find({ organizationId: tenant.organizationId })
    .sort({ shortcut: 1 })
    .limit(200)
    .lean();
  return rows.map((r) => ({ id: r._id.toString(), shortcut: r.shortcut, body: r.body }));
}

export async function saveQuickReply(deps: InboxDeps, input: unknown) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'inbox.quick_replies_manage');
  const d = parse(
    z.strictObject({
      shortcut: z.string().regex(/^[a-z0-9_-]{1,30}$/),
      body: z.string().trim().min(1).max(1000),
    }),
    input,
  );
  try {
    await deps.inbox.QuickReply.updateOne(
      { organizationId: tenant.organizationId, shortcut: d.shortcut },
      { $set: { body: d.body }, $setOnInsert: { createdBy: actor.userId } },
      { upsert: true },
    );
  } catch (err) {
    if (isDuplicateKeyError(err)) throw new AppError('CONFLICT', 'That shortcut already exists');
    throw err;
  }
  return { saved: true };
}

export async function deleteQuickReply(deps: InboxDeps, shortcut: string) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'inbox.quick_replies_manage');
  if (typeof shortcut !== 'string') throw new AppError('VALIDATION_FAILED', 'Invalid shortcut');
  await deps.inbox.QuickReply.deleteOne({ organizationId: tenant.organizationId, shortcut });
  return { deleted: true };
}

// ---------------------------------------------------------------- realtime (ADR-005, INBOX-002)

/** Events after `afterId` for the caller's organization (IDs only). */
export async function eventsSince(deps: InboxDeps, afterId: string | null) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'inbox.view');
  const filter: Record<string, unknown> = { organizationId: tenant.organizationId };
  if (afterId && Types.ObjectId.isValid(afterId))
    filter._id = trusted({ $gt: new Types.ObjectId(afterId) });
  else filter.at = trusted({ $gte: new Date(deps.c.now().getTime() - 1000) });
  const rows = await deps.inbox.RealtimeEvent.find(filter).sort({ _id: 1 }).limit(100).lean();
  return rows.map((e) => ({
    id: e._id.toString(),
    kind: e.kind,
    conversationId: e.conversationId?.toString() ?? null,
  }));
}

// ---------------------------------------------------------------- mock helper

/**
 * Development only (mock provider): a customer message from `phone` to the organization's
 * number, delivered through the real signed webhook path so the worker processes it.
 */
export async function simulateCustomerMessage(deps: InboxDeps, input: unknown) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'inbox.reply');
  if (
    !deps.wa ||
    !deps.allowSimulation ||
    deps.c.providerName !== 'mock' ||
    deps.c.billing.config.production
  ) {
    throw new AppError('FORBIDDEN', 'Only available with the simulated WhatsApp provider');
  }
  const d = parse(
    z.strictObject({
      phone: z.string().regex(/^\+?\d{8,15}$/),
      text: z.string().trim().min(1).max(1000),
      name: z.string().trim().max(80).optional(),
    }),
    input,
  );
  const number = await deps.c.wa.WhatsAppNumber.findOne({
    organizationId: tenant.organizationId,
    status: 'connected',
  }).lean();
  if (!number) throw new AppError('NUMBER_RESTRICTED', 'Connect a WhatsApp number first');
  const acc = await deps.c.wa.WhatsAppAccount.findOne({
    _id: number.accountId,
    organizationId: tenant.organizationId,
  }).lean();
  const digits = d.phone.replace(/\D/g, '');
  const payload = metaInboundTextPayload({
    wabaId: acc?.wabaId ?? '',
    phoneNumberId: number.phoneNumberId,
    from: digits,
    id: `wamid.SIM${new Types.ObjectId().toString()}`,
    text: d.text,
    at: deps.c.now(),
  }) as { entry: { changes: { value: { contacts: { profile: { name: string } }[] } }[] }[] };
  if (d.name) payload.entry[0]!.changes[0]!.value.contacts[0]!.profile.name = d.name;
  const body = Buffer.from(JSON.stringify(payload));
  const r = await ingestMetaWebhook(deps.wa, body, signMetaBody(body, deps.wa.metaAppSecret));
  return { status: r.status };
}

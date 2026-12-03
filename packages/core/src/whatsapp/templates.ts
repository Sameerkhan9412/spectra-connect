import { isDuplicateKeyError, trusted, withTxn } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import {
  META_TEMPLATE_LIMITS,
  TEMPLATE_CATEGORIES,
  type TemplateDefinition,
  type TemplateLimits,
} from '@spectra/whatsapp';
import { Types } from 'mongoose';
import { z } from 'zod';
import { recordAudit } from '../audit';
import { assertCan } from '../authz/policy';
import { currentContext } from '../context';
import { enqueue } from '../jobs/outbox';
import type { TemplateDoc } from './models';
import { accountRef, activeAccount, type WhatsAppDeps } from './service';

/**
 * Templates (TPL-001…007). Content rules come from sourced configuration (`META_TEMPLATE_LIMITS`,
 * PROVIDER_FACTS M5). Lifecycle: draft → pending (submitted) → approved / rejected; paused and
 * disabled arrive from the provider. Only drafts and rejected templates can be edited here;
 * editing approved templates follows provider rules [VERIFY] and is not offered yet (TPL-007).
 */

const SUBMISSIONS_PER_HOUR = 100; // M5: 100 creations per hour per account

const VAR_RE = /\{\{(\d{1,2})\}\}/g;

function variablesIn(text: string): number[] {
  return [...text.matchAll(VAR_RE)].map((m) => Number(m[1]));
}

export function templateSchema(limits: TemplateLimits = META_TEMPLATE_LIMITS) {
  const plain = (max: number) => z.string().trim().min(1).max(max);
  const button = z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('quick_reply'), text: plain(limits.buttonTextMax) }),
    z.strictObject({
      type: z.literal('url'),
      text: plain(limits.buttonTextMax),
      url: z.url({ protocol: /^https$/ }).max(2000),
    }),
    z.strictObject({
      type: z.literal('phone'),
      text: plain(limits.buttonTextMax),
      phone: z.string().regex(/^\+[1-9]\d{6,14}$/, 'Use international format, e.g. +919876543210'),
    }),
  ]);
  return z
    .strictObject({
      name: z
        .string()
        .trim()
        .min(1)
        .max(limits.nameMax)
        .regex(/^[a-z0-9_]+$/, 'Use lowercase letters, numbers and underscores'),
      language: z
        .string()
        .regex(/^[a-z]{2,3}(_[A-Z]{2})?$/, 'Use a language code such as en or en_US'),
      category: z.enum(TEMPLATE_CATEGORIES),
      header: z
        .discriminatedUnion('type', [
          z.strictObject({ type: z.literal('text'), text: plain(limits.headerTextMax) }),
          z.strictObject({
            type: z.enum(['image', 'video', 'document']),
            mediaRef: z.string().max(200).optional(),
          }),
        ])
        .optional(),
      body: plain(limits.bodyMax),
      footer: plain(limits.footerMax).optional(),
      buttons: z.array(button).max(limits.buttonsMax).optional(),
      examples: z.array(z.string().trim().min(1).max(200)).max(limits.variablesMax).optional(),
    })
    .superRefine((t, ctx) => {
      const vars = variablesIn(t.body);
      const distinct = [...new Set(vars)].sort((a, b) => a - b);
      if (distinct.some((v, i) => v !== i + 1)) {
        ctx.addIssue({
          code: 'custom',
          path: ['body'],
          message: 'Number variables {{1}}, {{2}}… in order, without gaps',
        });
      }
      if (distinct.length > limits.variablesMax) {
        ctx.addIssue({
          code: 'custom',
          path: ['body'],
          message: `At most ${limits.variablesMax} variables`,
        });
      }
      if ((t.examples?.length ?? 0) !== distinct.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['examples'],
          message: 'Give one sample value for each variable',
        });
      }
      if (t.header?.type === 'text' && variablesIn(t.header.text).length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['header'],
          message: 'Header variables are not supported yet',
        });
      }
      const count = (type: string) => t.buttons?.filter((b) => b.type === type).length ?? 0;
      if (count('quick_reply') > limits.quickReplyMax) {
        ctx.addIssue({
          code: 'custom',
          path: ['buttons'],
          message: `At most ${limits.quickReplyMax} quick replies`,
        });
      }
      if (count('url') > limits.urlButtonsMax) {
        ctx.addIssue({
          code: 'custom',
          path: ['buttons'],
          message: `At most ${limits.urlButtonsMax} link buttons`,
        });
      }
      if (count('phone') > limits.phoneButtonsMax) {
        ctx.addIssue({
          code: 'custom',
          path: ['buttons'],
          message: `At most ${limits.phoneButtonsMax} call button`,
        });
      }
    });
}

function parseDefinition(input: unknown): TemplateDefinition {
  const r = templateSchema().safeParse(input);
  if (!r.success) {
    const first = r.error.issues[0];
    throw new AppError('VALIDATION_FAILED', first?.message ?? 'Check the template', {
      fields: r.error.issues.map((i) => i.path.join('.')),
    });
  }
  return r.data as TemplateDefinition;
}

function oid(id: string): Types.ObjectId {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'Template not found');
  return new Types.ObjectId(id);
}

export function templateView(t: TemplateDoc) {
  return {
    id: t._id.toString(),
    name: t.name,
    language: t.language,
    category: t.category,
    providerCategory: t.providerCategory ?? null,
    categoryChangedAt: t.categoryChangedAt ?? null,
    status: t.status,
    rejectionReason: t.rejectionReason ?? null,
    readOnly: t.readOnly,
    definition: t.definition,
    updatedAt: t.updatedAt,
  };
}

async function requireAccount(deps: WhatsAppDeps, orgId: Types.ObjectId) {
  const acc = await activeAccount(deps, orgId);
  if (!acc) throw new AppError('CONFLICT', 'Connect WhatsApp before creating templates');
  return acc;
}

/** TPL-005 (5h): header media must be an available library file of the header's kind. */
async function checkHeaderMedia(
  deps: WhatsAppDeps,
  org: Types.ObjectId,
  def: TemplateDefinition,
  required: boolean,
) {
  const h = def.header;
  if (!h || h.type === 'text') return;
  if (!h.mediaRef) {
    if (required) throw new AppError('CONFLICT', 'Choose a header file from the media library');
    return;
  }
  const ok = deps.hooks?.headerMediaOk
    ? await deps.hooks.headerMediaOk(org, h.mediaRef, h.type)
    : false;
  if (!ok) {
    throw new AppError(
      'VALIDATION_FAILED',
      `Choose a ready ${h.type} from the media library for the header`,
      { fields: ['header'] },
    );
  }
}

export async function createTemplate(deps: WhatsAppDeps, input: unknown) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'templates.manage');
  const def = parseDefinition(input);
  await checkHeaderMedia(deps, tenant.organizationId, def, false);
  const acc = await requireAccount(deps, tenant.organizationId);
  const now = deps.now();
  try {
    return await withTxn(deps.conn, async (session) => {
      const [doc] = await deps.wa.Template.create(
        [
          {
            organizationId: tenant.organizationId,
            accountId: acc._id,
            name: def.name,
            language: def.language,
            category: def.category,
            definition: def,
            status: 'draft',
            readOnly: false,
            createdBy: actor.userId,
          },
        ],
        { session },
      );
      await recordAudit(
        deps.core,
        ctx!,
        { action: 'template.created', target: { kind: 'template', id: doc!._id.toString() } },
        session,
        now,
      );
      return { templateId: doc!._id.toString() };
    });
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new AppError('CONFLICT', 'A template with this name and language already exists', {
        fields: ['name'],
      });
    }
    throw err;
  }
}

/** Drafts and rejected templates only; name and language are fixed once created. */
export async function updateTemplate(
  deps: WhatsAppDeps,
  args: { templateId: string; data: unknown },
) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'templates.manage');
  const id = oid(args.templateId);
  const current = await deps.wa.Template.findOne({
    _id: id,
    organizationId: tenant.organizationId,
  }).lean();
  if (!current) throw new AppError('NOT_FOUND', 'Template not found');
  const def = parseDefinition({
    ...(args.data as object),
    name: current.name,
    language: current.language,
  });
  await checkHeaderMedia(deps, tenant.organizationId, def, false);
  const res = await deps.wa.Template.updateOne(
    {
      _id: id,
      organizationId: tenant.organizationId,
      status: trusted({ $in: ['draft', 'rejected'] }) as unknown as 'draft',
      readOnly: false,
      version: current.version,
    },
    {
      $set: { definition: def, category: def.category, status: 'draft' },
      $unset: { rejectionReason: '' },
      $inc: { version: 1 },
    },
  );
  if (res.matchedCount === 0) {
    throw new AppError('CONFLICT', 'Only drafts and rejected templates can be edited');
  }
}

/** TPL-003: submit for review through the adapter. Review results arrive by webhook. */
export async function submitTemplate(deps: WhatsAppDeps, args: { templateId: string }) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'templates.manage');
  const id = oid(args.templateId);
  const now = deps.now();
  const recent = await deps.wa.Template.countDocuments({
    organizationId: tenant.organizationId,
    submittedAt: trusted({ $gte: new Date(now.getTime() - 3600_000) }) as unknown as Date,
  });
  if (recent >= SUBMISSIONS_PER_HOUR) {
    throw new AppError('RATE_LIMITED', 'Too many template submissions in the last hour');
  }
  const draft = await deps.wa.Template.findOne({
    _id: id,
    organizationId: tenant.organizationId,
  }).lean();
  if (draft) await checkHeaderMedia(deps, tenant.organizationId, draft.definition, true);
  // Claim first so two clicks cannot submit twice.
  const tpl = await deps.wa.Template.findOneAndUpdate(
    {
      _id: id,
      organizationId: tenant.organizationId,
      status: trusted({ $in: ['draft', 'rejected'] }) as unknown as 'draft',
      readOnly: false,
    },
    {
      $set: { status: 'pending', submittedAt: now },
      $unset: { rejectionReason: '' },
      $inc: { version: 1 },
    },
    { returnDocument: 'after' },
  ).lean();
  if (!tpl) throw new AppError('CONFLICT', 'Only drafts and rejected templates can be submitted');
  let providerTemplateId: string;
  try {
    const acc = await accountRef(deps, tenant.organizationId, tpl.accountId);
    ({ providerTemplateId } = await deps.provider.submitTemplate(acc, tpl.definition));
  } catch (err) {
    await deps.wa.Template.updateOne(
      { _id: id, organizationId: tenant.organizationId, status: 'pending' },
      { $set: { status: 'draft' }, $unset: { submittedAt: '' }, $inc: { version: 1 } },
    );
    if (err instanceof AppError) throw err;
    throw new AppError('INTERNAL', 'The template could not be submitted. Please try again.');
  }
  await withTxn(deps.conn, async (session) => {
    await deps.wa.Template.updateOne(
      { _id: id, organizationId: tenant.organizationId },
      { $set: { providerTemplateId } },
      { session },
    );
    if (deps.providerName === 'mock') {
      // The mock reviews asynchronously and reports through the normal signed webhook path.
      const acc = await deps.wa.WhatsAppAccount.findOne(
        { _id: tpl.accountId, organizationId: tenant.organizationId },
        { wabaId: 1 },
        { session },
      ).lean();
      await enqueue(
        deps.outbox,
        session,
        {
          type: 'mock.template_review',
          dedupKey: `mock-review:${providerTemplateId}:${now.getTime()}`,
          payload: {
            wabaId: acc!.wabaId,
            providerTemplateId,
            name: tpl.name,
            language: tpl.language,
          },
        },
        now,
      );
    }
    await recordAudit(
      deps.core,
      ctx!,
      { action: 'template.submitted', target: { kind: 'template', id: args.templateId } },
      session,
      now,
    );
  });
}

export async function listTemplates(deps: WhatsAppDeps) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'templates.view');
  const docs = await deps.wa.Template.find({ organizationId: tenant.organizationId })
    .sort({ updatedAt: -1 })
    .limit(500)
    .lean();
  return docs.map(templateView);
}

export async function getTemplate(deps: WhatsAppDeps, templateId: string) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'templates.view');
  const doc = await deps.wa.Template.findOne({
    _id: oid(templateId),
    organizationId: tenant.organizationId,
  }).lean();
  if (!doc) throw new AppError('NOT_FOUND', 'Template not found');
  return templateView(doc);
}

/**
 * TPL-007: deletion. Blocked while referenced by scheduled or running campaigns (campaigns
 * arrive in 5f; the check is added there). Submitted templates are also deleted at the provider.
 */
export async function deleteTemplate(deps: WhatsAppDeps, args: { templateId: string }) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'templates.manage');
  const id = oid(args.templateId);
  const tpl = await deps.wa.Template.findOne({
    _id: id,
    organizationId: tenant.organizationId,
  }).lean();
  if (!tpl) throw new AppError('NOT_FOUND', 'Template not found');
  // 5d-10: claim first (version bump) so a concurrent edit or delete cannot interleave with the
  // provider call; delete one language by ID rather than every language by name [VERIFY].
  const claimed = await deps.wa.Template.updateOne(
    { _id: id, organizationId: tenant.organizationId, version: tpl.version },
    { $inc: { version: 1 } },
  );
  if (claimed.modifiedCount === 0)
    throw new AppError('CONFLICT', 'The template changed. Try again.');
  if (tpl.providerTemplateId) {
    const acc = await accountRef(deps, tenant.organizationId, tpl.accountId);
    await deps.provider.deleteTemplate(acc, {
      name: tpl.name,
      providerTemplateId: tpl.providerTemplateId,
    });
  }
  const now = deps.now();
  await withTxn(deps.conn, async (session) => {
    await deps.wa.Template.deleteOne(
      { _id: id, organizationId: tenant.organizationId, version: tpl.version + 1 },
      { session },
    );
    await recordAudit(
      deps.core,
      ctx!,
      {
        action: 'template.deleted',
        target: { kind: 'template', id: args.templateId },
        diff: { name: tpl.name },
      },
      session,
      now,
    );
  });
}

/** TPL-006: imports templates that already exist in the WABA (read-only until edited). */
export async function syncTemplates(deps: WhatsAppDeps) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'templates.manage');
  const acc = await requireAccount(deps, tenant.organizationId);
  const remote = await deps.provider.listTemplates(
    await accountRef(deps, tenant.organizationId, acc._id),
  );
  let added = 0;
  let updated = 0;
  let conflicts = 0;
  for (const r of remote) {
    // 5d-11: provider data is validated like our own before it is stored.
    if (!/^[a-z0-9_]{1,512}$/.test(r.name) || !/^[a-z]{2,3}(_[A-Z]{2})?$/.test(r.language)) {
      conflicts++;
      continue;
    }
    const checked = r.definition ? templateSchema().safeParse(r.definition) : null;
    const key = {
      organizationId: tenant.organizationId,
      accountId: acc._id,
      name: r.name,
      language: r.language,
    };
    const current = await deps.wa.Template.findOne(key, {
      providerTemplateId: 1,
      status: 1,
      providerCategory: 1,
    }).lean();
    if (
      current &&
      current.providerTemplateId === r.providerTemplateId &&
      current.status === r.status &&
      current.providerCategory === r.category
    ) {
      continue; // unchanged: no write (keeps updatedAt and the version stable)
    }
    if (current && current.providerTemplateId !== r.providerTemplateId) {
      // 5d-11: a local template with the same name that was never submitted (or belongs to a
      // different provider template) keeps its own state; the conflict is reported instead.
      conflicts++;
      continue;
    }
    const res = await deps.wa.Template.updateOne(
      key,
      {
        $set: {
          providerTemplateId: r.providerTemplateId,
          status: r.status,
          providerCategory: r.category,
        },
        ...(current ? { $inc: { version: 1 } } : {}),
        $setOnInsert: {
          category: r.category,
          definition: checked?.success
            ? checked.data
            : { name: r.name, language: r.language, category: r.category, body: '' },
          readOnly: true,
          createdBy: actor.userId,
          ...(current ? {} : { version: 0 }),
        },
      },
      { upsert: true },
    );
    if (res.upsertedCount) added++;
    else updated++;
  }
  if (added || updated || conflicts) {
    await withTxn(deps.conn, (session) =>
      recordAudit(
        deps.core,
        ctx!,
        {
          action: 'templates.synced',
          target: { kind: 'whatsapp_account', id: acc._id.toString() },
          diff: { added, updated, conflicts },
        },
        session,
        deps.now(),
      ),
    );
  }
  return { added, updated, conflicts };
}

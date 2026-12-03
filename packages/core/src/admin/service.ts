import { trusted, withTxn } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import { Types, type Connection } from 'mongoose';
import { z } from 'zod';
import { recordAudit } from '../audit';
import { adminTenantContext, assertPlatformAdmin, platformAudit } from '../billing/admin';
import { findLiveSubscription } from '../billing/subscriptions';
import { balancesOf, big, moneyTxn, postInTxn, type BillingDeps } from '../billing/wallet';
import { pauseCampaignsForSuspension } from '../campaigns/engine';
import type { CampaignDeps } from '../campaigns/deps';
import { currentContext, runWithContext, type RequestContext } from '../context';
import type { OutboxModel } from '../jobs/outbox';
import type { CoreModels } from '../models';
import { organizationSM } from '../tenancy/state-machines';
import type { WhatsAppModels } from '../whatsapp/models';
import {
  BREAK_GLASS_SCOPES,
  FEATURE_FLAGS,
  type AdminModels,
  type AdjustmentDoc,
  type FeatureFlagKey,
} from './models';

/**
 * Platform admin console services (ADMIN-001…010, BILL-019/020, PLAT-002, U-06, U-18).
 * Every function requires an MFA-verified platform admin; changes need re-auth and a reason and
 * are written to the platform audit log (and the organization's audit log when they affect it).
 * Views show operational metadata only; tenant content needs a break-glass grant (ADMIN-009).
 */
export interface AdminDeps {
  conn: Connection;
  core: CoreModels;
  admin: AdminModels;
  billing: BillingDeps;
  campaigns: CampaignDeps;
  wa: WhatsAppModels;
  outbox: OutboxModel;
  now: () => Date;
  /** Adjustments above this need a second admin (U-06, default ₹10,000, configurable). */
  dualApprovalPaise: bigint;
  /** Owner notification (break-glass, suspension), wired to email by the web app. */
  notifyOwners?: (organizationId: Types.ObjectId, subject: string, text: string) => Promise<void>;
  log?: { warn: (o: object, m: string) => void; info: (o: object, m: string) => void };
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw new AppError('VALIDATION_FAILED', r.error.issues[0]?.message ?? 'Invalid input', {
      issues: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return r.data;
}

const oid = z
  .string()
  .refine((v) => Types.ObjectId.isValid(v), 'Invalid ID')
  .transform((v) => new Types.ObjectId(v));
const reason = z.string().trim().min(5, 'Give a reason (at least 5 characters)').max(500);
const ticketRef = z.string().trim().min(2, 'A ticket reference is required').max(80);

function adminCtx(opts: { reauth?: boolean; now?: Date } = {}) {
  const ctx = currentContext();
  const admin = assertPlatformAdmin(ctx, opts);
  return { ctx: ctx!, admin };
}

/** Platform admin status (the web app builds the admin actor only for active admins). */
export async function isPlatformAdmin(deps: Pick<AdminDeps, 'admin'>, userId: string) {
  return !!(await deps.admin.PlatformAdmin.exists({ userId, status: 'active' }));
}

/** Granting is a command-line operation, never a UI action (no self-service escalation). */
export async function grantPlatformAdmin(
  deps: Pick<AdminDeps, 'admin' | 'now'>,
  a: { userId: string; email: string; grantedBy: string },
) {
  await deps.admin.PlatformAdmin.updateOne(
    { userId: a.userId },
    {
      $set: { email: a.email, status: 'active', grantedBy: a.grantedBy, grantedAt: deps.now() },
      $unset: { revokedAt: 1 },
    },
    { upsert: true },
  );
}

// ---------------------------------------------------------------- tenants (ADMIN-002/003)

const tenantListInput = z.strictObject({
  search: z.string().trim().max(80).optional(),
  status: z.enum(['active', 'suspended', 'pending_deletion']).optional(),
});

async function tenantSummary(deps: AdminDeps, ctx: RequestContext, orgId: Types.ObjectId) {
  return runWithContext(adminTenantContext(ctx, orgId), async () => {
    const members = await deps.core.Membership.countDocuments({
      organizationId: orgId,
      status: 'active',
    });
    const sub = await findLiveSubscription(deps.billing, orgId);
    const wallet = await deps.billing.billing.Wallet.findOne({ organizationId: orgId }).lean();
    const numbers = await deps.wa.WhatsAppNumber.find(
      { organizationId: orgId },
      { status: 1, displayPhone: 1, qualityRating: 1 },
    ).lean();
    const since = new Date(deps.now().getTime() - 30 * 24 * 3600_000);
    const sent30d = await deps.campaigns.campaigns.Message.countDocuments({
      organizationId: orgId,
      direction: 'out',
      createdAt: trusted({ $gte: since }) as unknown as Date,
    });
    const b = wallet ? balancesOf(wallet) : null;
    return {
      members,
      subscription: sub ? { status: sub.status, planCode: sub.planCode } : null,
      wallet: b
        ? {
            availablePaise: b.available.toString(),
            reservedPaise: b.reserved.toString(),
            outstandingPaise: b.outstanding.toString(),
          }
        : null,
      numbers: numbers.map((n) => ({
        id: n._id.toString(),
        status: n.status,
        displayPhone: (n as { displayPhone?: string }).displayPhone ?? '',
        quality: (n as { qualityRating?: string }).qualityRating ?? null,
      })),
      sent30d,
    };
  });
}

export async function listTenants(deps: AdminDeps, input: unknown = {}) {
  const { ctx } = adminCtx();
  const d = parse(tenantListInput, input);
  const escaped = d.search?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const orgs = await deps.core.Organization.find({
    ...(d.status ? { status: d.status } : { status: trusted({ $ne: 'deleted' }) }),
    ...(escaped ? { name: trusted({ $regex: escaped, $options: 'i' }) } : {}),
  } as never)
    .setOptions({ crossTenant: 'admin tenant list' })
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();
  const rows = [];
  for (const o of orgs) {
    rows.push({
      id: o._id.toString(),
      name: o.name,
      status: o.status,
      createdAt: o.createdAt.toISOString(),
      ...(await tenantSummary(deps, ctx, o._id)),
    });
  }
  return rows;
}

export async function tenantDetail(deps: AdminDeps, organizationId: string) {
  const { ctx, admin } = adminCtx();
  const orgId = parse(oid, organizationId);
  const o = await deps.core.Organization.findOne({ _id: orgId } as never)
    .setOptions({ crossTenant: 'admin tenant detail' })
    .lean();
  if (!o || o.status === 'deleted') throw new AppError('NOT_FOUND', 'Organization not found');
  const summary = await tenantSummary(deps, ctx, orgId);
  const campaigns = await runWithContext(adminTenantContext(ctx, orgId), () =>
    deps.campaigns.campaigns.Campaign.aggregate<{ _id: string; n: number }>([
      { $match: { organizationId: orgId } },
      { $group: { _id: '$status', n: { $sum: 1 } } },
    ]),
  );
  const openCases = await deps.billing.billing.ReconciliationCase.countDocuments({
    organizationId: orgId,
    status: 'open',
  } as never).setOptions({ crossTenant: 'admin tenant cases' });
  const grants = await deps.admin.BreakGlassGrant.find({
    organizationId: orgId,
    adminUserId: admin.userId,
    revokedAt: trusted({ $exists: false }),
    expiresAt: trusted({ $gt: deps.now() }),
  } as never).lean();
  const audit = await deps.core.PlatformAuditLog.find({ organizationId: orgId } as never)
    .sort({ at: -1 })
    .limit(20)
    .lean();
  return {
    id: o._id.toString(),
    name: o.name,
    status: o.status,
    timezone: o.timezone,
    country: o.country,
    createdAt: o.createdAt.toISOString(),
    ...summary,
    campaigns: Object.fromEntries(campaigns.map((c) => [c._id, c.n])),
    openCases,
    myGrants: grants.map((g) => ({
      id: g._id.toString(),
      scope: g.scope,
      expiresAt: g.expiresAt.toISOString(),
    })),
    audit: audit.map((a) => ({
      action: a.action,
      actor: a.actor.id,
      reason: a.reason ?? null,
      at: a.at.toISOString(),
    })),
  };
}

const statusInput = z.strictObject({
  organizationId: oid,
  status: z.enum(['active', 'suspended']),
  reason,
});

/** ADMIN-003 / TEN-009: suspend or reactivate, with reason, re-auth and audit. */
export async function setTenantStatus(deps: AdminDeps, input: unknown) {
  const { ctx } = adminCtx({ reauth: true, now: deps.now() });
  const d = parse(statusInput, input);
  const o = await deps.core.Organization.findOne({ _id: d.organizationId } as never)
    .setOptions({ crossTenant: 'admin tenant status' })
    .lean();
  if (!o || o.status === 'deleted') throw new AppError('NOT_FOUND', 'Organization not found');
  if (o.status === d.status) return { status: o.status, pausedCampaigns: 0 };
  if (!organizationSM.canTransition(o.status, d.status)) {
    throw new AppError('INVALID_TRANSITION', `Cannot change ${o.status} to ${d.status}`);
  }
  const tctx = adminTenantContext(ctx, d.organizationId);
  const now = deps.now();
  await runWithContext(tctx, () =>
    withTxn(deps.conn, async (session) => {
      const r = await deps.core.Organization.updateOne(
        { _id: d.organizationId, status: o.status } as never,
        { $set: { status: d.status } },
        { session },
      ).setOptions({ crossTenant: 'admin tenant status' });
      if (r.modifiedCount !== 1) throw new AppError('CONFLICT', 'The organization changed; reload');
      const event = {
        action: d.status === 'suspended' ? 'org.suspended' : 'org.reactivated',
        target: { kind: 'organization', id: d.organizationId.toString() },
        diff: { from: o.status, to: d.status },
        reason: d.reason,
      };
      await recordAudit(deps.core, tctx, event, session, now);
      await platformAudit(
        deps.billing,
        ctx,
        { ...event, organizationId: d.organizationId },
        session,
      );
    }),
  );
  let paused = 0;
  if (d.status === 'suspended') {
    paused = await runWithContext(tctx, () =>
      pauseCampaignsForSuspension(deps.campaigns, d.organizationId, tctx),
    );
  }
  await deps.notifyOwners?.(
    d.organizationId,
    d.status === 'suspended'
      ? 'Your organization has been suspended'
      : 'Your organization is active again',
    d.status === 'suspended'
      ? `Sending is paused while the organization is suspended. Reason: ${d.reason}`
      : 'Sending is available again. Paused campaigns stay paused until you resume them.',
  );
  return { status: d.status, pausedCampaigns: paused };
}

// ---------------------------------------------------------------- feature flags (ADMIN-005)

export async function listFlags(deps: AdminDeps) {
  adminCtx();
  const rows = await deps.admin.FeatureFlag.find({}).sort({ key: 1, scope: 1 }).lean();
  const plans = await deps.billing.billing.Plan.find(
    {},
    { code: 1, name: 1, version: 1, status: 1, quotas: 1, pricePaise: 1, provisional: 1 },
  ).lean();
  return {
    known: Object.entries(FEATURE_FLAGS).map(([key, label]) => ({ key, label })),
    flags: rows.map((f) => ({
      id: f._id.toString(),
      key: f.key,
      label: FEATURE_FLAGS[f.key],
      scope: f.scope,
      refId: f.refId,
      enabled: f.enabled,
      updatedAt: f.updatedAt.toISOString(),
    })),
    plans: plans.map((p) => ({
      code: p.code,
      name: p.name,
      version: p.version,
      status: p.status,
      pricePaise: big(p.pricePaise).toString(),
      quotas: p.quotas,
      provisional: p.provisional,
    })),
  };
}

const flagInput = z
  .strictObject({
    key: z.enum(Object.keys(FEATURE_FLAGS) as [FeatureFlagKey, ...FeatureFlagKey[]]),
    scope: z.enum(['global', 'plan', 'org']),
    refId: z.string().trim().max(64).default(''),
    enabled: z.boolean().nullable(), // null removes the override
    reason,
  })
  .refine(
    (f) => (f.scope === 'global' ? f.refId === '' : f.refId.length > 0),
    'Choose a plan or organization',
  )
  .refine((f) => f.scope !== 'org' || Types.ObjectId.isValid(f.refId), 'Invalid organization ID')
  .refine((f) => f.scope !== 'plan' || /^[a-z0-9_-]{2,40}$/.test(f.refId), 'Invalid plan code');

export async function setFlag(deps: AdminDeps, input: unknown) {
  const { ctx, admin } = adminCtx({ reauth: true, now: deps.now() });
  const d = parse(flagInput, input);
  const now = deps.now();
  const filter = { key: d.key, scope: d.scope, refId: d.refId };
  await withTxn(deps.conn, async (session) => {
    if (d.enabled === null) await deps.admin.FeatureFlag.deleteOne(filter, { session });
    else
      await deps.admin.FeatureFlag.updateOne(
        filter,
        { $set: { enabled: d.enabled, updatedBy: admin.userId, updatedAt: now } },
        { upsert: true, session },
      );
    await platformAudit(
      deps.billing,
      ctx,
      {
        action: 'flag.set',
        target: { kind: 'feature_flag', id: `${d.key}:${d.scope}:${d.refId}` },
        diff: { enabled: d.enabled },
        reason: d.reason,
        ...(d.scope === 'org' ? { organizationId: new Types.ObjectId(d.refId) } : {}),
      },
      session,
    );
  });
}

// ---------------------------------------------------------------- refunds (ADMIN-006, BILL-019)

export async function listRefundRequests(deps: AdminDeps) {
  adminCtx();
  const rows = await deps.billing.billing.Refund.find({} as never)
    .setOptions({ crossTenant: 'admin refund list' })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  return rows.map((r) => ({
    id: r._id.toString(),
    organizationId: r.organizationId.toString(),
    status: r.status,
    walletAmountPaise: big(
      (r as { walletAmountPaise?: unknown }).walletAmountPaise ?? 0n,
    ).toString(),
    reason: (r as { reason?: string }).reason ?? '',
    decisionReason: (r as { decisionReason?: string }).decisionReason ?? null,
    createdAt: (r as { createdAt?: Date }).createdAt?.toISOString() ?? null,
  }));
}

// ---------------------------------------------------------------- adjustments (BILL-020, U-06)

const adjustmentInput = z.strictObject({
  organizationId: oid,
  direction: z.enum(['credit', 'debit']),
  amountPaise: z
    .string()
    .regex(/^[1-9]\d{0,11}$/, 'Enter an amount in paise')
    .transform((v) => BigInt(v)),
  reason,
  ticketRef,
});

async function applyAdjustment(
  deps: AdminDeps,
  ctx: RequestContext,
  a: AdjustmentDoc,
  approver: string,
  singleApprover: boolean,
) {
  const tctx = adminTenantContext(ctx, a.organizationId);
  const now = deps.now();
  await runWithContext(tctx, () =>
    moneyTxn(deps.billing, async (session) => {
      const r = await deps.admin.Adjustment.updateOne(
        { _id: a._id, status: 'pending_approval' },
        {
          $set: {
            status: 'applied',
            decidedBy: approver,
            decidedAt: now,
            ...(singleApprover ? { singleApprover: true } : {}),
          },
        },
        { session },
      );
      if (r.modifiedCount !== 1)
        throw new AppError('CONFLICT', 'This adjustment was already decided');
      const wallet = await deps.billing.billing.Wallet.findOne(
        { organizationId: a.organizationId },
        null,
        { session },
      ).lean();
      if (!wallet) throw new AppError('NOT_FOUND', 'This organization has no wallet yet');
      // Compensating ledger entries only (no existing entry is changed, BILL-020).
      await postInTxn(
        deps.billing,
        session,
        wallet,
        [
          {
            type: a.direction === 'credit' ? 'ADJUSTMENT_CREDIT' : 'ADJUSTMENT_DEBIT',
            amount: big(a.amountPaise),
          },
        ],
        {
          idempotencyKey: `adjustment:${a._id.toString()}`,
          ref: { kind: 'adjustment', id: a._id.toString(), label: `Adjustment (${a.ticketRef})` },
          ctx: tctx,
          reason: a.reason,
        },
      );
      const event = {
        action: 'wallet.adjusted',
        target: { kind: 'adjustment', id: a._id.toString() },
        diff: {
          direction: a.direction,
          amountPaise: big(a.amountPaise).toString(),
          ticketRef: a.ticketRef,
          requestedBy: a.requestedBy,
          approvedBy: approver,
          ...(singleApprover ? { singleApprover: true } : {}),
        },
        reason: a.reason,
      };
      await recordAudit(deps.core, tctx, event, session, now);
      await platformAudit(
        deps.billing,
        ctx,
        { ...event, organizationId: a.organizationId },
        session,
      );
    }),
  );
}

/**
 * BILL-020 / U-06: up to the threshold one admin applies it at once; above it a second admin
 * must approve, unless only one active admin exists (applied and flagged `singleApprover`).
 */
export async function requestAdjustment(deps: AdminDeps, input: unknown) {
  const { ctx, admin } = adminCtx({ reauth: true, now: deps.now() });
  const d = parse(adjustmentInput, input);
  const org = await deps.core.Organization.findOne({ _id: d.organizationId } as never)
    .setOptions({ crossTenant: 'admin adjustment' })
    .lean();
  if (!org) throw new AppError('NOT_FOUND', 'Organization not found');
  const [doc] = await deps.admin.Adjustment.create([
    {
      organizationId: d.organizationId,
      direction: d.direction,
      amountPaise: d.amountPaise,
      reason: d.reason,
      ticketRef: d.ticketRef,
      status: 'pending_approval',
      requestedBy: admin.userId,
      createdAt: deps.now(),
    },
  ]);
  const a = doc!.toObject();
  const above = d.amountPaise > deps.dualApprovalPaise;
  const admins = await deps.admin.PlatformAdmin.countDocuments({ status: 'active' });
  if (!above || admins <= 1) {
    await applyAdjustment(deps, ctx, a, admin.userId, above);
    return { id: a._id.toString(), status: 'applied' as const, singleApprover: above };
  }
  await platformAudit(deps.billing, ctx, {
    action: 'wallet.adjustment_requested',
    target: { kind: 'adjustment', id: a._id.toString() },
    diff: { direction: d.direction, amountPaise: d.amountPaise.toString(), ticketRef: d.ticketRef },
    reason: d.reason,
    organizationId: d.organizationId,
  });
  return { id: a._id.toString(), status: 'pending_approval' as const, singleApprover: false };
}

export async function decideAdjustment(
  deps: AdminDeps,
  input: { adjustmentId: string; approve: boolean; reason: string },
) {
  const { ctx, admin } = adminCtx({ reauth: true, now: deps.now() });
  const id = parse(oid, input.adjustmentId);
  const why = parse(reason, input.reason);
  const a = await deps.admin.Adjustment.findById(id).lean();
  if (!a || a.status !== 'pending_approval')
    throw new AppError('NOT_FOUND', 'Pending adjustment not found');
  if (a.requestedBy === admin.userId) {
    throw new AppError('FORBIDDEN', 'A second administrator must approve this adjustment');
  }
  if (input.approve) {
    await applyAdjustment(deps, ctx, a, admin.userId, false);
    return { status: 'applied' as const };
  }
  await deps.admin.Adjustment.updateOne(
    { _id: id, status: 'pending_approval' },
    { $set: { status: 'rejected', decidedBy: admin.userId, decidedAt: deps.now() } },
  );
  await platformAudit(deps.billing, ctx, {
    action: 'wallet.adjustment_rejected',
    target: { kind: 'adjustment', id: id.toString() },
    reason: why,
    organizationId: a.organizationId,
  });
  return { status: 'rejected' as const };
}

export async function listAdjustments(deps: AdminDeps) {
  const { admin } = adminCtx();
  const rows = await deps.admin.Adjustment.find({}).sort({ createdAt: -1 }).limit(100).lean();
  return rows.map((a) => ({
    id: a._id.toString(),
    organizationId: a.organizationId.toString(),
    direction: a.direction,
    amountPaise: big(a.amountPaise).toString(),
    reason: a.reason,
    ticketRef: a.ticketRef,
    status: a.status,
    requestedBy: a.requestedBy,
    decidedBy: a.decidedBy ?? null,
    singleApprover: !!a.singleApprover,
    canDecide: a.status === 'pending_approval' && a.requestedBy !== admin.userId,
    createdAt: a.createdAt.toISOString(),
  }));
}

// ---------------------------------------------------------------- cases (ADMIN-007)

const caseListInput = z.strictObject({
  status: z.enum(['open', 'resolved']).default('open'),
  kind: z.string().trim().max(60).optional(),
});

export async function listCases(deps: AdminDeps, input: unknown = {}) {
  adminCtx();
  const d = parse(caseListInput, input);
  const rows = await deps.billing.billing.ReconciliationCase.find({
    status: d.status,
    ...(d.kind ? { kind: d.kind } : {}),
  } as never)
    .setOptions({ crossTenant: 'admin case list' })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  return rows.map((c) => ({
    id: c._id.toString(),
    kind: c.kind,
    organizationId: c.organizationId?.toString() ?? null,
    refs: c.refs,
    expected: c.expected ?? null,
    actual: c.actual ?? null,
    status: c.status,
    notes: c.notes.map((n) => ({ at: n.at.toISOString(), by: n.by, text: n.text })),
    openedBy: c.openedBy,
    createdAt: c.createdAt.toISOString(),
  }));
}

const caseNoteInput = z.strictObject({
  caseId: oid,
  text: z.string().trim().min(3, 'Write a note').max(2000),
  resolve: z.boolean().default(false),
});

/** Notes and resolution (resolving requires a note explaining the outcome). */
export async function updateCase(deps: AdminDeps, input: unknown) {
  const { ctx, admin } = adminCtx();
  const d = parse(caseNoteInput, input);
  const now = deps.now();
  const c = await deps.billing.billing.ReconciliationCase.findOne({ _id: d.caseId } as never)
    .setOptions({ crossTenant: 'admin case update' })
    .lean();
  if (!c) throw new AppError('NOT_FOUND', 'Case not found');
  if (c.status === 'resolved') throw new AppError('CONFLICT', 'This case is already resolved');
  await withTxn(deps.conn, async (session) => {
    const r = await deps.billing.billing.ReconciliationCase.updateOne(
      { _id: d.caseId, status: 'open' } as never,
      {
        $push: { notes: { at: now, by: admin.userId, text: d.text } },
        ...(d.resolve ? { $set: { status: 'resolved' } } : {}),
      },
      { session },
    ).setOptions({ crossTenant: 'admin case update' });
    if (r.modifiedCount !== 1) throw new AppError('CONFLICT', 'The case changed; reload');
    await platformAudit(
      deps.billing,
      ctx,
      {
        action: d.resolve ? 'case.resolved' : 'case.noted',
        target: { kind: 'reconciliation_case', id: d.caseId.toString() },
        diff: { kind: c.kind },
        ...(c.organizationId ? { organizationId: c.organizationId } : {}),
      },
      session,
    );
  });
}

// ---------------------------------------------------------------- operations (ADMIN-008)

export async function opsOverview(deps: AdminDeps) {
  adminCtx();
  const now = deps.now();
  const byType = await deps.outbox.aggregate<{
    _id: { type: string; status: string };
    n: number;
    oldest: Date;
  }>([
    { $match: { status: { $in: ['pending', 'dispatched', 'dead'] } } },
    {
      $group: {
        _id: { type: '$type', status: '$status' },
        n: { $sum: 1 },
        oldest: { $min: '$availableAt' },
      },
    },
    { $sort: { n: -1 } },
  ]);
  const dead = await deps.outbox
    .find(
      { status: 'dead' },
      { type: 1, attempts: 1, lastError: 1, availableAt: 1, organizationId: 1 },
    )
    .sort({ availableAt: -1 })
    .limit(25)
    .lean();
  const webhooks = await deps.wa.WebhookEvent.aggregate<{ _id: string; n: number }>([
    { $match: { status: { $in: ['received', 'failed', 'quarantined'] } } },
    { $group: { _id: '$status', n: { $sum: 1 } } },
  ]).option({ crossTenant: 'admin ops' });
  const openCases = await deps.billing.billing.ReconciliationCase.countDocuments({
    status: 'open',
  } as never).setOptions({
    crossTenant: 'admin ops',
  });
  return {
    queues: byType.map((q) => ({
      type: q._id.type,
      status: q._id.status,
      count: q.n,
      oldestMinutes: Math.max(0, Math.round((now.getTime() - q.oldest.getTime()) / 60_000)),
    })),
    dead: dead.map((e) => ({
      id: e._id.toString(),
      type: e.type,
      attempts: e.attempts,
      // Error class only; messages may hold identifiers, so they are cut short.
      lastError: (e.lastError ?? '').slice(0, 120),
      organizationId: e.organizationId?.toString() ?? null,
    })),
    webhooks: Object.fromEntries(webhooks.map((w) => [w._id, w.n])),
    openCases,
  };
}

/** Re-queues a dead job once (handlers are idempotent by design); audited. */
export async function replayDeadJob(deps: AdminDeps, input: { eventId: string; reason: string }) {
  const { ctx } = adminCtx({ reauth: true, now: deps.now() });
  const id = parse(oid, input.eventId);
  const why = parse(reason, input.reason);
  const r = await deps.outbox
    .findOneAndUpdate(
      { _id: id, status: 'dead' },
      {
        $set: { status: 'pending', attempts: 0, availableAt: deps.now() },
        $unset: { lastError: 1, leaseUntil: 1 },
      },
      { returnDocument: 'after' },
    )
    .lean();
  if (!r) throw new AppError('NOT_FOUND', 'Dead job not found');
  await platformAudit(deps.billing, ctx, {
    action: 'ops.job_replayed',
    target: { kind: 'outbox_event', id: id.toString() },
    diff: { type: r.type },
    reason: why,
    ...(r.organizationId ? { organizationId: r.organizationId } : {}),
  });
}

// ---------------------------------------------------------------- break-glass (ADMIN-009, U-18)

const grantInput = z.strictObject({
  organizationId: oid,
  scope: z.enum(BREAK_GLASS_SCOPES),
  reason,
  ticketRef,
  minutes: z.number().int().min(5).max(240).default(60),
});

export async function createBreakGlassGrant(deps: AdminDeps, input: unknown) {
  const { ctx, admin } = adminCtx({ reauth: true, now: deps.now() });
  const d = parse(grantInput, input);
  const now = deps.now();
  const org = await deps.core.Organization.findOne({ _id: d.organizationId } as never)
    .setOptions({ crossTenant: 'admin break-glass' })
    .lean();
  if (!org) throw new AppError('NOT_FOUND', 'Organization not found');
  const tctx = adminTenantContext(ctx, d.organizationId);
  let grantId = '';
  await runWithContext(tctx, () =>
    withTxn(deps.conn, async (session) => {
      const [g] = await deps.admin.BreakGlassGrant.create(
        [
          {
            adminUserId: admin.userId,
            organizationId: d.organizationId,
            scope: d.scope,
            reason: d.reason,
            ticketRef: d.ticketRef,
            createdAt: now,
            expiresAt: new Date(now.getTime() + d.minutes * 60_000),
          },
        ],
        { session },
      );
      grantId = g!._id.toString();
      const event = {
        action: 'support.access_granted',
        target: { kind: 'break_glass_grant', id: grantId },
        diff: { scope: d.scope, minutes: d.minutes, ticketRef: d.ticketRef },
        reason: d.reason,
      };
      // Visible to the organization (its audit log) and to the platform.
      await recordAudit(deps.core, tctx, event, session, now);
      await platformAudit(
        deps.billing,
        ctx,
        { ...event, organizationId: d.organizationId },
        session,
      );
    }),
  );
  await deps.notifyOwners?.(
    d.organizationId,
    'Platform support accessed your organization',
    `A platform administrator was granted ${d.minutes} minutes of read access to your ${d.scope} (ticket ${d.ticketRef}). Reason: ${d.reason}`,
  );
  return { grantId };
}

export async function revokeBreakGlassGrant(deps: AdminDeps, grantId: string) {
  const { ctx, admin } = adminCtx();
  const id = parse(oid, grantId);
  const g = await deps.admin.BreakGlassGrant.findOneAndUpdate(
    { _id: id, adminUserId: admin.userId, revokedAt: trusted({ $exists: false }) } as never,
    { $set: { revokedAt: deps.now() } },
  ).lean();
  if (!g) throw new AppError('NOT_FOUND', 'Grant not found');
  await platformAudit(deps.billing, ctx, {
    action: 'support.access_revoked',
    target: { kind: 'break_glass_grant', id: id.toString() },
    organizationId: g.organizationId,
  });
}

/** Tenant content, only under an active grant of this admin for this scope; every read audited. */
export async function readTenantContent(
  deps: AdminDeps,
  input: { organizationId: string; scope: 'contacts' | 'messages' },
) {
  const { ctx, admin } = adminCtx();
  const orgId = parse(oid, input.organizationId);
  const now = deps.now();
  const grant = await deps.admin.BreakGlassGrant.findOne({
    adminUserId: admin.userId,
    organizationId: orgId,
    scope: input.scope,
    revokedAt: trusted({ $exists: false }),
    expiresAt: trusted({ $gt: now }),
  } as never).lean();
  if (!grant) throw new AppError('FORBIDDEN', 'An active support access grant is required');
  const tctx = adminTenantContext(ctx, orgId);
  const rows = await runWithContext(tctx, async () => {
    if (input.scope === 'messages') {
      const ms = await deps.campaigns.campaigns.Message.find({ organizationId: orgId })
        .sort({ createdAt: -1 })
        .limit(50)
        .lean();
      return ms.map((m) => ({
        id: m._id.toString(),
        direction: m.direction,
        type: m.type,
        status: m.status,
        body: m.body ?? '',
        at: (m.providerAt ?? m.createdAt).toISOString(),
      }));
    }
    const cs = await deps.campaigns.contacts.contacts.Contact.find({ organizationId: orgId })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    return cs.map((c) => ({ id: c._id.toString(), name: c.name ?? '', phone: c.phoneE164 ?? '' }));
  });
  await platformAudit(deps.billing, ctx, {
    action: 'support.content_read',
    target: { kind: input.scope, id: orgId.toString() },
    diff: { grantId: grant._id.toString(), rows: rows.length },
    organizationId: orgId,
  });
  return { grantExpiresAt: grant.expiresAt.toISOString(), rows };
}

// ---------------------------------------------------------------- audit (ADMIN-010)

export async function platformAuditLog(deps: AdminDeps, input: { organizationId?: string } = {}) {
  adminCtx();
  const filter =
    input.organizationId && Types.ObjectId.isValid(input.organizationId)
      ? { organizationId: new Types.ObjectId(input.organizationId) }
      : {};
  const rows = await deps.core.PlatformAuditLog.find(filter as never)
    .sort({ at: -1 })
    .limit(200)
    .lean();
  return rows.map((a) => ({
    id: a._id.toString(),
    action: a.action,
    actor: `${a.actor.type}:${a.actor.id}`,
    target: `${a.target.kind}:${a.target.id}`,
    organizationId: (a as { organizationId?: Types.ObjectId }).organizationId?.toString() ?? null,
    reason: a.reason ?? null,
    diff: a.diff ?? null,
    at: a.at.toISOString(),
  }));
}

// ---------------------------------------------------------------- pricing (ADMIN-004)

/** Pricing versions for review; creation and verification use the billing services (BILL-022/025). */
export async function listPricingVersions(deps: AdminDeps) {
  adminCtx();
  const rows = await deps.billing.billing.PricingVersion.find({})
    .sort({ effectiveFrom: -1 })
    .limit(100)
    .lean();
  return rows.map((v) => ({
    id: v._id.toString(),
    scope: v.scope.kind + (v.scope.refId ? `:${v.scope.refId}` : ''),
    status: v.status,
    effectiveFrom: v.effectiveFrom.toISOString(),
    rates: v.rates.length,
    markup:
      v.markup.type === 'bps'
        ? `${v.markup.bps ?? 0} bps`
        : `${big(v.markup.paise ?? 0n).toString()} paise`,
    synthetic: v.synthetic,
    sourceUrl: v.sourceUrl ?? null,
    verifiedBy: v.verifiedBy ?? null,
    createdBy: v.createdBy,
  }));
}

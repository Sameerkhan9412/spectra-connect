import { trusted, withTxn } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import { Types, type ClientSession, type Connection } from 'mongoose';
import { z } from 'zod';
import { recordAudit } from '../audit';
import { adminTenantContext, assertPlatformAdmin, platformAudit } from '../billing/admin';
import { findLiveSubscription } from '../billing/subscriptions';
import { balancesOf, big, moneyTxn, postInTxn, type BillingDeps } from '../billing/wallet';
import { pauseCampaignsForSuspension } from '../campaigns/engine';
import { closeLinesInTxn } from '../campaigns/lines';
import { OPEN_REFUND } from '../billing/refunds';
import { applyLineOutcomeInTxn } from '../billing/reservations';
import type { CampaignDeps } from '../campaigns/deps';
import { currentContext, runWithContext, type RequestContext } from '../context';
import { enqueue, type OutboxModel } from '../jobs/outbox';
import { queueAccountEmail } from '../notifications/service';
import type { IdentityAdmin } from './identity';
import type { CoreModels } from '../models';
import { organizationSM } from '../tenancy/state-machines';
import type { WhatsAppModels } from '../whatsapp/models';
import {
  BREAK_GLASS_SCOPES,
  FEATURE_FLAGS,
  type AdminModels,
  type AdjustmentDoc,
  type FeatureFlagKey,
  type MfaRecoveryLimits,
} from './models';

/**
 * Platform admin console services (ADMIN-001â€¦010, BILL-019/020, PLAT-002, U-06, U-18).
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
  /** Adjustments above this need a second admin (U-06, default â‚¹10,000, configurable). */
  dualApprovalPaise: bigint;
  /** Pending adjustments expire undecided after this long (P6-6, default 7 days, configurable). */
  adjustmentExpiryMs: number;
  /** Owner two-factor recovery (AUTH-012): delay after approval before the reset (default 24 h). */
  mfaRecoveryDelayMs: number;
  /** D-065: recovery abuse limits (configurable; secure defaults apply when omitted). */
  mfaRecoveryLimits?: Partial<MfaRecoveryLimits>;
  /** Identity store access for two-factor recovery (provided by the app; optional in tests). */
  identity?: IdentityAdmin;
  log?: { warn: (o: object, m: string) => void; info: (o: object, m: string) => void };
}

/**
 * 5i-S02: owner notifications are queued in the same transaction as the change they describe,
 * then delivered (and retried) by the worker's `owner.notify` job.
 */
async function queueOwnerNotice(
  deps: AdminDeps,
  session: ClientSession,
  organizationId: Types.ObjectId,
  dedupKey: string,
  subject: string,
  text: string,
) {
  await enqueue(
    deps.outbox,
    session,
    {
      type: 'owner.notify',
      organizationId,
      dedupKey: `owner-notify:${dedupKey}`,
      payload: { organizationId: organizationId.toString(), subject, text },
    },
    deps.now(),
  );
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

/* Granting admin rights is done only by the worker's admin:grant script (5i-S15: no export). */

/** User IDs of an organization's active owners (owner notifications, U-18 / TEN-009). */
export async function ownerUserIds(core: CoreModels, organizationId: Types.ObjectId) {
  const rows = await runWithContext(
    { actor: { kind: 'system', job: 'membership-directory' }, correlationId: 'owner-notify' },
    () =>
      core.Membership.find({ organizationId, role: 'organization_owner', status: 'active' })
        .setOptions({ crossTenant: 'owner notification' })
        .lean(),
  );
  return rows.map((r) => r.userId);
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
  if (!Types.ObjectId.isValid(organizationId))
    throw new AppError('NOT_FOUND', 'Organization not found');
  const orgId = new Types.ObjectId(organizationId);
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
  // Only active <-> suspended here: a customer's deletion request is never cancelled by an admin.
  if (o.status !== 'active' && o.status !== 'suspended') {
    throw new AppError('INVALID_TRANSITION', `This organization is ${o.status.replace('_', ' ')}`);
  }
  if (o.status === d.status) {
    // A retry after a partial failure finishes the pause step (idempotent).
    const again =
      d.status === 'suspended'
        ? await runWithContext(adminTenantContext(ctx, d.organizationId), () =>
            pauseCampaignsForSuspension(
              deps.campaigns,
              d.organizationId,
              adminTenantContext(ctx, d.organizationId),
            ),
          )
        : 0;
    return { status: o.status, pausedCampaigns: again };
  }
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
      await queueOwnerNotice(
        deps,
        session,
        d.organizationId,
        `${d.status}:${d.organizationId.toString()}:${now.getTime()}`,
        d.status === 'suspended'
          ? 'Your organization has been suspended'
          : 'Your organization is active again',
        d.status === 'suspended'
          ? `Sending is paused while the organization is suspended. Reason: ${d.reason}`
          : 'Sending is available again. Paused campaigns stay paused until you resume them.',
      );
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
  .refine((f) => f.scope !== 'org' || /^[0-9a-f]{24}$/i.test(f.refId), 'Invalid organization ID')
  .transform((f) => (f.scope === 'org' ? { ...f, refId: f.refId.toLowerCase() } : f))
  .refine((f) => f.scope !== 'plan' || /^[a-z0-9_-]{2,40}$/.test(f.refId), 'Invalid plan code');

export async function setFlag(deps: AdminDeps, input: unknown) {
  const { ctx, admin } = adminCtx({ reauth: true, now: deps.now() });
  const d = parse(flagInput, input);
  const now = deps.now();
  const filter = { key: d.key, scope: d.scope, refId: d.refId };
  if (d.scope === 'org') {
    const exists = await deps.core.Organization.exists({
      _id: new Types.ObjectId(d.refId),
    } as never).setOptions({
      crossTenant: 'admin flag target',
    });
    if (!exists) throw new AppError('NOT_FOUND', 'Organization not found');
  }
  const before = await deps.admin.FeatureFlag.findOne(filter).lean();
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
        diff: { before: before ? before.enabled : null, after: d.enabled },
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

/** Largest single adjustment (PLACEHOLDER â‚¹10,00,000); bigger corrections need several approved steps. */
export const MAX_ADJUSTMENT_PAISE = 100_000_000n;

const adjustmentInput = z.strictObject({
  organizationId: oid,
  direction: z.enum(['credit', 'debit']),
  amountPaise: z
    .string()
    .regex(/^[1-9]\d{0,11}$/, 'Enter an amount in paise')
    .transform((v) => BigInt(v))
    .refine((v) => v <= MAX_ADJUSTMENT_PAISE, 'Adjustments are limited to â‚¹10,00,000 each'),
  reason,
  ticketRef,
  clientRequestKey: z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,64}$/)
    .optional(),
});

/**
 * Applies an adjustment in one money transaction: the record (created here for immediate
 * adjustments, or moved from pending), the compensating ledger entry and both audit entries
 * (5i-B02/B09: no half-done record is ever left behind).
 */
async function applyAdjustment(
  deps: AdminDeps,
  ctx: RequestContext,
  a: Omit<AdjustmentDoc, 'status'> & { status?: AdjustmentDoc['status'] },
  approver: string,
  opts: { create: boolean; singleApprover: boolean; approvalReason?: string; window?: string },
) {
  const tctx = adminTenantContext(ctx, a.organizationId);
  const now = deps.now();
  await runWithContext(tctx, () =>
    moneyTxn(deps.billing, async (session) => {
      const decided = {
        status: 'applied' as const,
        decidedBy: approver,
        decidedAt: now,
        ...(opts.approvalReason ? { decisionReason: opts.approvalReason } : {}),
        ...(opts.singleApprover ? { singleApprover: true } : {}),
      };
      if (opts.create) {
        await deps.admin.Adjustment.create([{ ...a, ...decided }], { session });
      } else {
        // P6-6: an expired request can never be approved, even if the expiry job has not run yet.
        const r = await deps.admin.Adjustment.updateOne(
          {
            _id: a._id,
            status: 'pending_approval',
            expiresAt: trusted({ $gt: now }),
          },
          { $set: decided },
          { session },
        );
        if (r.modifiedCount !== 1)
          throw new AppError('CONFLICT', 'This adjustment was already decided or has expired');
      }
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
          ...(opts.approvalReason ? { approvalReason: opts.approvalReason } : {}),
          ...(opts.window ? { windowTotalPaise: opts.window } : {}),
          ...(opts.singleApprover ? { singleApprover: true } : {}),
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

const DUAL_WINDOW_MS = 24 * 3600_000;

/**
 * BILL-020 / U-06: one admin applies an adjustment at once only while their total for that
 * organization over the last 24 hours (applied and pending, this one included) stays within the
 * threshold (5i-B03: splitting cannot avoid the second approver). Above it a second admin must
 * approve, unless only one active admin exists (applied and flagged `singleApprover`).
 */
export async function requestAdjustment(deps: AdminDeps, input: unknown) {
  const { ctx, admin } = adminCtx({ reauth: true, now: deps.now() });
  const d = parse(adjustmentInput, input);
  const org = await deps.core.Organization.findOne({ _id: d.organizationId } as never)
    .setOptions({ crossTenant: 'admin adjustment' })
    .lean();
  if (!org || org.status === 'deleted' || org.status === 'pending_deletion') {
    throw new AppError('NOT_FOUND', 'Organization not found or closing');
  }
  const now = deps.now();
  // 5i-B03: the same form submitted twice returns the first adjustment.
  const existing = d.clientRequestKey
    ? await deps.admin.Adjustment.findOne({
        requestedBy: admin.userId,
        clientRequestKey: d.clientRequestKey,
      }).lean()
    : null;
  if (existing) {
    return {
      id: existing._id.toString(),
      status: existing.status,
      singleApprover: !!existing.singleApprover,
      duplicate: true,
    };
  }
  const recent = await deps.admin.Adjustment.find({
    organizationId: d.organizationId,
    requestedBy: admin.userId,
    status: trusted({ $in: ['applied', 'pending_approval'] }),
    createdAt: trusted({ $gte: new Date(now.getTime() - DUAL_WINDOW_MS) }),
  } as never).lean();
  const windowTotal = recent.reduce((t, r) => t + big(r.amountPaise), 0n) + d.amountPaise;
  const above = windowTotal > deps.dualApprovalPaise;
  const admins = await deps.admin.PlatformAdmin.countDocuments({ status: 'active' });
  const record = {
    _id: new Types.ObjectId(),
    organizationId: d.organizationId,
    direction: d.direction,
    amountPaise: d.amountPaise,
    reason: d.reason,
    ticketRef: d.ticketRef,
    requestedBy: admin.userId,
    ...(d.clientRequestKey ? { clientRequestKey: d.clientRequestKey } : {}),
    createdAt: now,
  };
  if (!above || admins <= 1) {
    await applyAdjustment(deps, ctx, record, admin.userId, {
      create: true,
      singleApprover: above,
      window: windowTotal.toString(),
    });
    return {
      id: record._id.toString(),
      status: 'applied' as const,
      singleApprover: above,
      duplicate: false,
    };
  }
  const expiresAt = new Date(now.getTime() + deps.adjustmentExpiryMs);
  await withTxn(deps.conn, async (session) => {
    await deps.admin.Adjustment.create([{ ...record, status: 'pending_approval', expiresAt }], {
      session,
    });
    await platformAudit(
      deps.billing,
      ctx,
      {
        action: 'wallet.adjustment_requested',
        target: { kind: 'adjustment', id: record._id.toString() },
        diff: {
          direction: d.direction,
          amountPaise: d.amountPaise.toString(),
          windowTotalPaise: windowTotal.toString(),
          ticketRef: d.ticketRef,
          expiresAt: expiresAt.toISOString(),
        },
        reason: d.reason,
        organizationId: d.organizationId,
      },
      session,
    );
  });
  return {
    id: record._id.toString(),
    status: 'pending_approval' as const,
    singleApprover: false,
    duplicate: false,
  };
}

/**
 * Approve (a different, active admin; the requester must still be an admin) or reject; the
 * requester may withdraw their own request (5i-B07). Decisions are race-safe and audited with
 * the decider's reason (5i-B06/B08).
 */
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
  // 6a-B01: a request from before expiry existed gets its deadline first; it is refused only if
  // that deadline has really passed (never a false "expired" that invites a duplicate request).
  const expiredNow = async () => {
    await expireAdjustments(deps, { only: a._id, triggeredBy: admin.userId });
    const fresh = await deps.admin.Adjustment.findById(id).lean();
    return !fresh || fresh.status === 'expired' || !fresh.expiresAt
      ? true
      : fresh.expiresAt.getTime() <= deps.now().getTime();
  };
  if (!a.expiresAt || a.expiresAt.getTime() <= deps.now().getTime()) {
    if (await expiredNow()) {
      throw new AppError('CONFLICT', 'This adjustment request has expired. Submit a new one.');
    }
  }
  const own = a.requestedBy === admin.userId;
  if (input.approve) {
    if (own) throw new AppError('FORBIDDEN', 'A second administrator must approve this adjustment');
    if (!(await isPlatformAdmin(deps, a.requestedBy))) {
      throw new AppError(
        'CONFLICT',
        'The requesting administrator no longer has access. Reject this request.',
      );
    }
    await applyAdjustment(deps, ctx, a, admin.userId, {
      create: false,
      singleApprover: false,
      approvalReason: why,
    });
    return { status: 'applied' as const };
  }
  await withTxn(deps.conn, async (session) => {
    const r = await deps.admin.Adjustment.updateOne(
      {
        _id: id,
        status: 'pending_approval',
        expiresAt: trusted({ $gt: deps.now() }),
      },
      {
        $set: {
          status: own ? 'cancelled' : 'rejected',
          decidedBy: admin.userId,
          decidedAt: deps.now(),
          decisionReason: why,
        },
      },
      { session },
    );
    if (r.modifiedCount !== 1)
      throw new AppError('CONFLICT', 'This adjustment was already decided');
    await platformAudit(
      deps.billing,
      ctx,
      {
        action: own ? 'wallet.adjustment_cancelled' : 'wallet.adjustment_rejected',
        target: { kind: 'adjustment', id: id.toString() },
        reason: why,
        organizationId: a.organizationId,
      },
      session,
    );
  });
  return { status: own ? ('cancelled' as const) : ('rejected' as const) };
}

export async function listAdjustments(deps: AdminDeps) {
  const { admin } = adminCtx();
  const now = deps.now().getTime();
  const open = (a: AdjustmentDoc) =>
    a.status === 'pending_approval' && !!a.expiresAt && a.expiresAt.getTime() > now;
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
    decisionReason: a.decisionReason ?? null,
    singleApprover: !!a.singleApprover,
    canDecide: open(a) && a.requestedBy !== admin.userId,
    canCancel: open(a) && a.requestedBy === admin.userId,
    createdAt: a.createdAt.toISOString(),
    expiresAt: a.expiresAt?.toISOString() ?? null,
  }));
}

/**
 * P6-6: pending adjustments expire undecided (background job, idempotent). The record and its
 * audit history stay; the status becomes `expired` with a platform audit entry, and the
 * active administrators (the requester included while still an admin) are emailed. A conditional update makes expiry and approval mutually exclusive.
 */
export async function expireAdjustments(
  deps: AdminDeps,
  opts: { only?: Types.ObjectId; limit?: number; triggeredBy?: string } = {},
): Promise<number> {
  const now = deps.now();
  // 6a-B03: the requester (if still an admin) and every other active admin who could approve.
  const admins = (
    await deps.admin.PlatformAdmin.find({ status: 'active' }, { userId: 1 }).lean()
  ).map((x) => x.userId);
  // Records created before expiry existed get their deadline first (createdAt + period).
  const legacy = await deps.admin.Adjustment.find(
    { status: 'pending_approval', expiresAt: trusted({ $exists: false }) },
    { createdAt: 1 },
  )
    .limit(500)
    .lean();
  for (const l of legacy) {
    await deps.admin.Adjustment.updateOne(
      { _id: l._id, expiresAt: trusted({ $exists: false }) },
      { $set: { expiresAt: new Date(l.createdAt.getTime() + deps.adjustmentExpiryMs) } },
    );
  }
  const due = await deps.admin.Adjustment.find({
    ...(opts.only ? { _id: opts.only } : {}),
    status: 'pending_approval',
    expiresAt: trusted({ $lte: now }) as unknown as Date,
  })
    .limit(opts.limit ?? 200)
    .lean();
  const ctx: RequestContext = {
    actor: { kind: 'system', job: 'scheduler' },
    correlationId: `adjustment-expiry:${now.getTime()}`,
  };
  let n = 0;
  for (const a of due) {
    const done = await withTxn(deps.conn, async (session) => {
      const r = await deps.admin.Adjustment.updateOne(
        {
          _id: a._id,
          status: 'pending_approval',
          expiresAt: trusted({ $lte: now }),
        },
        {
          $set: {
            status: 'expired',
            decidedAt: now,
            decisionReason: 'Expired without a decision',
          },
        },
        { session },
      );
      if (r.modifiedCount !== 1) return false;
      await platformAudit(
        deps.billing,
        ctx,
        {
          action: 'wallet.adjustment_expired',
          target: { kind: 'adjustment', id: a._id.toString() },
          diff: {
            amountPaise: big(a.amountPaise).toString(),
            ticketRef: a.ticketRef,
            ...(opts.triggeredBy ? { triggeredBy: opts.triggeredBy } : {}),
          },
          organizationId: a.organizationId,
        },
        session,
      );
      for (const userId of admins) {
        await queueAccountEmail(
          deps.outbox,
          session,
          {
            userId,
            kind: 'adjustment_expired',
            data: { ticketRef: a.ticketRef, amountPaise: big(a.amountPaise).toString() },
            dedupKey: `adjustment-expired:${a._id.toString()}:${userId}`,
          },
          now,
        );
      }
      return true;
    });
    if (done) n += 1;
  }
  return n;
}

// ---------------------------------------------------------------- cases (ADMIN-007)

const caseListInput = z.strictObject({
  status: z.enum(['open', 'resolved']).default('open'),
  kind: z.string().trim().max(60).optional(),
});

export async function listCases(deps: AdminDeps, input: unknown = {}) {
  adminCtx();
  const d = parse(caseListInput, input);
  const find = (extra: Record<string, unknown>, limit: number) =>
    deps.billing.billing.ReconciliationCase.find({
      status: d.status,
      ...(d.kind ? { kind: d.kind } : {}),
      ...extra,
    } as never)
      .setOptions({ crossTenant: 'admin case list' })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
  // R52: escalated cases are old by nature, so they are fetched on their own and never pushed off
  // the list by newer ones.
  const [urgent, recent] = await Promise.all([
    find({ priority: trusted({ $exists: true }) }, 100),
    find({}, 100),
  ]);
  const seen = new Set(urgent.map((c) => c._id.toString()));
  const rows = [...urgent, ...recent.filter((c) => !seen.has(c._id.toString()))];
  // R52: highest priority first.
  const rank = { high: 3, billing: 2, warning: 1 };
  rows.sort((x, y) => (y.priority ? rank[y.priority] : 0) - (x.priority ? rank[x.priority] : 0));
  return rows.map((c) => ({
    id: c._id.toString(),
    kind: c.kind,
    priority: c.priority ?? null,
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

const REFUND_CASE_KINDS = [
  'refund_amount_mismatch',
  'refund_stuck',
  'refund_submit_ambiguous',
  'refund_provider_ambiguous',
];

const caseNoteInput = z.strictObject({
  caseId: oid,
  text: z.string().trim().min(3, 'Write a note').max(2000),
  resolve: z.boolean().default(false),
});

/** Notes and resolution (resolving requires a note explaining the outcome). */
/** Whether the reservation line behind an escalated case is still open (funds held). */
async function escalatedLineOpen(
  deps: AdminDeps,
  org: Types.ObjectId,
  refs: Record<string, string>,
  session: ClientSession,
): Promise<boolean> {
  const hex = /^[0-9a-f]{24}$/;
  const openStatus = (st: string | undefined) => st === 'held' || st === 'pending_reconciliation';
  if (refs.recipientId) {
    if (!hex.test(refs.recipientId)) return true;
    const rec = await deps.campaigns.campaigns.CampaignRecipient.findOne(
      { _id: new Types.ObjectId(refs.recipientId), organizationId: org },
      { line: 1 },
      { session },
    ).lean();
    return openStatus(rec?.line.status);
  }
  if (!refs.reservationId || !hex.test(refs.reservationId)) return true;
  const res = await deps.billing.billing.Reservation.findOne(
    { _id: new Types.ObjectId(refs.reservationId), organizationId: org },
    { line: 1 },
    { session },
  ).lean();
  return openStatus(res?.line?.status);
}

export async function updateCase(deps: AdminDeps, input: unknown) {
  const d = parse(caseNoteInput, input);
  // 5i-B12: closing a money exception needs re-authentication.
  const { ctx, admin } = adminCtx(d.resolve ? { reauth: true, now: deps.now() } : {});
  const now = deps.now();
  const c = await deps.billing.billing.ReconciliationCase.findOne({ _id: d.caseId } as never)
    .setOptions({ crossTenant: 'admin case update' })
    .lean();
  if (!c) throw new AppError('NOT_FOUND', 'Case not found');
  if (c.status === 'resolved') throw new AppError('CONFLICT', 'This case is already resolved');
  await withTxn(deps.conn, async (session) => {
    // 6c-F1 (CR-009): an escalated uncertain send is closed by a release or charge decision,
    // never by a note while its funds are still held (they would stay held forever).
    if (d.resolve && c.kind === 'unknown_outcome_escalated' && c.organizationId) {
      const org = c.organizationId;
      const open = await runWithContext(adminTenantContext(ctx, org), () =>
        escalatedLineOpen(deps, org, c.refs, session),
      );
      if (open) {
        throw new AppError(
          'CONFLICT',
          'The amount for this message is still held. Record a release or charge decision instead.',
        );
      }
    }
    // R51/R52: a refund case stays open while its refund is unfinished (funds may be held).
    if (d.resolve && REFUND_CASE_KINDS.includes(c.kind) && c.organizationId) {
      const org = c.organizationId;
      const id = c.refs.refundId;
      const refund =
        id && /^[0-9a-f]{24}$/.test(id)
          ? await runWithContext(adminTenantContext(ctx, org), () =>
              deps.billing.billing.Refund.findOne(
                { _id: new Types.ObjectId(id), organizationId: org },
                { status: 1 },
                { session },
              ).lean(),
            )
          : null;
      if (refund && OPEN_REFUND.includes(refund.status)) {
        throw new AppError(
          'CONFLICT',
          'The refund is not finished. It closes by itself, or through a two-person decision.',
        );
      }
    }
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
        diff: { kind: c.kind, note: d.text },
        ...(d.resolve ? { reason: d.text } : {}),
        ...(c.organizationId ? { organizationId: c.organizationId } : {}),
      },
      session,
    );
  });
}

const unknownDecisionInput = z.strictObject({
  caseId: oid,
  // 6c-S09 (D-078): charging needs two administrators (`requestMoneyDecision`).
  decision: z.literal('release', 'A charge needs a request and a second administrator'),
  reason: z.string().trim().min(10, 'Describe the evidence (at least 10 characters)').max(1000),
});

/** Stored references are validated, never turned into fresh random IDs (6c-S06). */
function caseRef(v: string | undefined) {
  if (!v || !/^[0-9a-f]{24}$/.test(v))
    throw new AppError('CONFLICT', 'Case references are incomplete');
  return new Types.ObjectId(v);
}

const closedByProvider = () =>
  new AppError(
    'CONFLICT',
    'Meta already reported a status for this message and it is being settled or was closed. Reload; resolve the case with a note once the line is closed.',
  );

/**
 * Closes the held line of an escalated unknown outcome inside the caller's transaction: release,
 * or settle at the snapshot price with the same per-message key as a status webhook, so it can
 * never be charged twice. Refuses once the provider has reported anything. Never re-sends.
 */
export async function closeUnknownLineInTxn(
  deps: AdminDeps,
  session: ClientSession,
  tctx: RequestContext,
  c: { _id: Types.ObjectId; refs: Record<string, string> },
  org: Types.ObjectId,
  decision: 'release' | 'charge',
): Promise<void> {
  const now = deps.now();
  const Message = deps.campaigns.campaigns.Message;
  const reservationId = caseRef(c.refs.reservationId);
  // 6c-F3: decide only while the message itself still has no provider evidence.
  const loadUncertain = async (messageId: Types.ObjectId) => {
    const m = await Message.findOne({ _id: messageId, organizationId: org }, null, {
      session,
    }).lean();
    if (!m || m.status !== 'unknown' || (m.billing?.settlementState ?? 'none') !== 'none') {
      throw closedByProvider();
    }
  };
  // 6c-F2: the message records the decision, so later webhooks and reports agree with it.
  const markMessage = async (messageId: Types.ObjectId, charged: boolean) => {
    const u = await Message.updateOne(
      {
        _id: messageId,
        organizationId: org,
        status: 'unknown',
        'billing.settlementState': 'none',
      },
      charged
        ? {
            $set: { 'billing.settlementState': 'settled', 'billing.billable': true },
            $inc: { version: 1 },
          }
        : {
            $set: { status: 'failed_unreconciled', 'billing.settlementState': 'released' },
            $push: { statusHistory: { status: 'failed_unreconciled', at: now } },
            $inc: { version: 1 },
          },
      { session },
    );
    if (u.modifiedCount !== 1) throw closedByProvider();
  };
  if (c.refs.recipientId) {
    const rec = await deps.campaigns.campaigns.CampaignRecipient.findOne(
      { _id: caseRef(c.refs.recipientId), organizationId: org },
      null,
      { session },
    ).lean();
    if (!rec || rec.line.status !== 'pending_reconciliation') throw closedByProvider();
    if (!rec.messageId) throw new AppError('CONFLICT', 'Case references are incomplete');
    await loadUncertain(rec.messageId);
    await closeLinesInTxn(
      deps.campaigns,
      session,
      tctx,
      org,
      reservationId,
      decision === 'release'
        ? [{ recipient: rec, kind: 'release', adminDecision: true }]
        : [
            {
              recipient: rec,
              kind: 'settle',
              messageId: rec.messageId.toString(),
              adminDecision: true,
            },
          ],
    );
    await markMessage(rec.messageId, decision === 'charge');
    // 6c-F6: the campaign close check is queued in the same transaction.
    await enqueue(
      deps.outbox,
      session,
      {
        type: 'campaign.check_close',
        organizationId: org,
        dedupKey: `check-close:case:${c._id.toString()}`,
        payload: { organizationId: org.toString(), campaignId: rec.campaignId.toString() },
      },
      now,
    );
    return;
  }
  const res = await deps.billing.billing.Reservation.findOne(
    { _id: reservationId, organizationId: org },
    null,
    { session },
  ).lean();
  if (!res?.line || res.line.status !== 'pending_reconciliation') throw closedByProvider();
  if (res.ref.kind !== 'message') throw new AppError('CONFLICT', 'No message for this line');
  const messageId = caseRef(res.ref.id);
  await loadUncertain(messageId);
  await applyLineOutcomeInTxn(
    deps.billing,
    session,
    tctx,
    org,
    reservationId,
    decision === 'release'
      ? { kind: 'release', reason: 'unknown outcome released by an administrator' }
      : { kind: 'settle', messageId: res.ref.id },
    { adminDecision: true },
  );
  await markMessage(messageId, decision === 'charge');
}

/**
 * CR-009 (D-070): releases the held amount of an escalated unknown outcome (message →
 * failed_unreconciled; runbook docs/runbooks/UNCERTAIN_SENDS.md). Re-authentication, a reason,
 * the audit record and the case resolution happen in the same transaction as the money change. A
 * pending charge request for the case is superseded.
 */
export async function resolveUnknownOutcome(deps: AdminDeps, input: unknown) {
  const d = parse(unknownDecisionInput, input);
  const { ctx, admin } = adminCtx({ reauth: true, now: deps.now() });
  const c = await deps.billing.billing.ReconciliationCase.findOne({ _id: d.caseId } as never)
    .setOptions({ crossTenant: 'admin unknown-outcome decision' })
    .lean();
  if (!c || c.kind !== 'unknown_outcome_escalated' || !c.organizationId) {
    throw new AppError('NOT_FOUND', 'Escalated case not found');
  }
  if (c.status !== 'open') throw new AppError('CONFLICT', 'This case is already resolved');
  const org = c.organizationId;
  const tctx = adminTenantContext(ctx, org);
  const now = deps.now();
  await runWithContext(tctx, () =>
    moneyTxn(deps.billing, async (session) => {
      const open = await deps.billing.billing.ReconciliationCase.findOne(
        { _id: c._id, status: 'open' } as never,
        { _id: 1 },
        { session },
      )
        .setOptions({ crossTenant: 'admin unknown-outcome decision' })
        .lean();
      if (!open) throw new AppError('CONFLICT', 'This case is already resolved');
      await closeUnknownLineInTxn(deps, session, tctx, c, org, d.decision);
      await deps.admin.MoneyDecision.updateMany(
        { caseId: c._id, status: 'pending_approval' },
        {
          $set: {
            status: 'superseded',
            decidedAt: now,
            decisionReason: 'The held amount was released',
          },
          $unset: { activeKey: '' },
        },
        { session },
      );
      await deps.billing.billing.ReconciliationCase.updateOne(
        { _id: c._id, status: 'open' } as never,
        {
          $push: { notes: { at: now, by: admin.userId, text: `release: ${d.reason}` } },
          $set: { status: 'resolved' },
        },
        { session },
      ).setOptions({ crossTenant: 'admin unknown-outcome decision' });
      await platformAudit(
        deps.billing,
        ctx,
        {
          action: 'billing.unknown_outcome_released',
          target: { kind: 'reconciliation_case', id: c._id.toString() },
          diff: { refs: c.refs, decision: d.decision },
          reason: d.reason,
          organizationId: org,
        },
        session,
      );
    }),
  );
  return { decision: d.decision };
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
      // 5i-S13: the error class only (messages can carry customer data).
      lastError: (e.lastError ?? '').split(':')[0]!.slice(0, 60),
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
        // 5i-B01: attempts are kept (never reset), so handlers still see that earlier tries ran.
        $set: { status: 'pending', availableAt: deps.now() },
        $inc: { replays: 1 },
        $unset: { leaseUntil: 1 },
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
  if (!org || org.status === 'deleted') throw new AppError('NOT_FOUND', 'Organization not found');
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
      await queueOwnerNotice(
        deps,
        session,
        d.organizationId,
        `grant:${grantId}`,
        'Platform support accessed your organization',
        `A platform administrator was granted ${d.minutes} minutes of read access to your ${d.scope} (ticket ${d.ticketRef}). Reason: ${d.reason}`,
      );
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
  const tctx = adminTenantContext(ctx, g.organizationId);
  const event = {
    action: 'support.access_revoked',
    target: { kind: 'break_glass_grant', id: id.toString() },
  };
  await runWithContext(tctx, () =>
    withTxn(deps.conn, async (session) => {
      await recordAudit(deps.core, tctx, event, session, deps.now());
      await platformAudit(
        deps.billing,
        ctx,
        { ...event, organizationId: g.organizationId },
        session,
      );
    }),
  );
}

/** Tenant content, only under an active grant of this admin for this scope; every read audited. */
export async function readTenantContent(
  deps: AdminDeps,
  input: { organizationId: string; scope: 'contacts' | 'messages' },
) {
  const { ctx, admin } = adminCtx();
  const orgId = parse(oid, input.organizationId);
  const scope = parse(z.enum(['contacts', 'messages']), input.scope); // 5i-S09
  const now = deps.now();
  const grant = await deps.admin.BreakGlassGrant.findOne({
    adminUserId: admin.userId,
    organizationId: orgId,
    scope,
    revokedAt: trusted({ $exists: false }),
    expiresAt: trusted({ $gt: now }),
  } as never).lean();
  if (!grant) throw new AppError('FORBIDDEN', 'An active support access grant is required');
  const tctx = adminTenantContext(ctx, orgId);
  const rows = await runWithContext(tctx, async () => {
    if (scope === 'messages') {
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
  const event = {
    action: 'support.content_read',
    target: { kind: scope, id: orgId.toString() },
    diff: { grantId: grant._id.toString(), rows: rows.length },
  };
  // Visible to the organization as well (ADMIN-009).
  await runWithContext(tctx, () =>
    withTxn(deps.conn, async (session) => {
      await recordAudit(deps.core, tctx, event, session, now);
      await platformAudit(deps.billing, ctx, { ...event, organizationId: orgId }, session);
    }),
  );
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

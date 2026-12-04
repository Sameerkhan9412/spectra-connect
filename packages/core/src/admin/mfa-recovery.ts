import { trusted, withTxn } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { recordAudit, type AuditEvent } from '../audit';
import { adminTenantContext, assertPlatformAdmin, platformAudit } from '../billing/admin';
import { REAUTH_WINDOW_MS } from '../authz/policy';
import { currentContext, runWithContext, type RequestContext } from '../context';
import { enqueue } from '../jobs/outbox';
import { queueAccountEmail } from '../notifications/service';
import {
  IDENTITY_CHECKS,
  STRONG_IDENTITY_CHECKS,
  type IdentityCheck,
  type MfaRecoveryDoc,
} from './models';
import { isPlatformAdmin, type AdminDeps } from './service';

/**
 * Owner two-factor recovery (AUTH-012, D-059). A platform admin opens a request after the
 * documented identity verification (two checks, one strong; `docs/runbooks/MFA_RECOVERY.md`)
 * with a ticket and reason; a *second* admin approves; the reset takes effect 24 hours later
 * (configurable) so the owner can cancel it. The reset removes the secret and backup codes,
 * signs out every session, voids reset links and forces re-enrolment. Admins never see the
 * password, secret or codes. Every step is in the platform audit log and the audit log of each
 * organization the person owns, and the owner is emailed at each step.
 */

/** A second approval must arrive within this window. */
export const MFA_RECOVERY_APPROVAL_WINDOW_MS = 24 * 3600_000;
/** No new recovery for the same person within this period after a completed one (PLACEHOLDER). */
export const MFA_RECOVERY_COOLDOWN_MS = 30 * 24 * 3600_000;
/** Requests one admin may open per rolling 24 hours (abuse limit, PLACEHOLDER). */
export const MFA_RECOVERY_REQUESTS_PER_ADMIN_PER_DAY = 3;

/** Failed owner lookups one admin may make per rolling 24 hours (6a-S04, PLACEHOLDER). */
export const MFA_RECOVERY_FAILED_LOOKUPS_PER_ADMIN_PER_DAY = 5;
/** Requests for one person (any outcome) within the cooldown window before escalation (6a-S03). */
export const MFA_RECOVERY_REQUESTS_PER_PERSON = 3;

const DAY_MS = 24 * 3600_000;
const OWNER_CANCELLED = 'Cancelled by the account owner';
const NO_ELIGIBLE_OWNER =
  'No eligible organization owner with this email. Members recover through their organization owner; administrators use the emergency procedure.';

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw new AppError('VALIDATION_FAILED', r.error.issues[0]?.message ?? 'Invalid input', {
      issues: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return r.data;
}

const reason = z.string().trim().min(10, 'Give a reason (at least 10 characters)').max(500);
const ticketRef = z.string().trim().min(2, 'A ticket reference is required').max(80);
const oid = z
  .string()
  .refine((v) => Types.ObjectId.isValid(v), 'Invalid ID')
  .transform((v) => new Types.ObjectId(v));

const requestInput = z.strictObject({
  email: z
    .email()
    .max(254)
    .transform((v) => v.trim().toLowerCase()),
  reason,
  ticketRef,
  identityChecks: z
    .array(z.enum(Object.keys(IDENTITY_CHECKS) as [IdentityCheck, ...IdentityCheck[]]))
    .max(5)
    .transform((v) => [...new Set(v)])
    .refine((v) => v.length >= 2, 'Record at least two different identity checks')
    .refine(
      (v) => v.some((c) => STRONG_IDENTITY_CHECKS.has(c)),
      'One check must be a video ID match or a business document match',
    ),
  evidenceRef: z.string().trim().min(2, 'Where is the evidence kept?').max(120),
});

function adminOnly(deps: AdminDeps, reauth: boolean) {
  const ctx = currentContext();
  const admin = assertPlatformAdmin(ctx, reauth ? { reauth: true, now: deps.now() } : {});
  return { ctx: ctx!, admin };
}

function identity(deps: AdminDeps) {
  if (!deps.identity) throw new AppError('INTERNAL', 'Identity administration is not configured');
  return deps.identity;
}

export function maskEmail(email: string | null): string {
  if (!email) return '(deleted user)';
  const [local = '', domain = ''] = email.split('@');
  return `${local.slice(0, 1)}***@${domain}`;
}

/** Platform audit plus an entry in every organization the person owns (one transaction). */
async function auditEverywhere(
  deps: AdminDeps,
  ctx: RequestContext,
  r: Pick<MfaRecoveryDoc, '_id' | 'organizationIds'>,
  event: Omit<AuditEvent, 'target'>,
  session: ClientSession,
) {
  const full = { ...event, target: { kind: 'mfa_recovery', id: r._id.toString() } };
  await platformAudit(deps.billing, ctx, full, session);
  for (const org of r.organizationIds) {
    const tctx = adminTenantContext(ctx, org);
    await runWithContext(tctx, () => recordAudit(deps.core, tctx, full, session, deps.now()));
  }
}

async function ownedOrganizations(deps: AdminDeps, userId: string) {
  const rows = await deps.core.Membership.find({
    userId,
    role: 'organization_owner',
    status: 'active',
  } as never)
    .setOptions({ crossTenant: 'mfa recovery owner check' })
    .lean();
  return rows.map((m) => m.organizationId);
}

/** Abuse monitoring: limit hits are audited and logged as warnings. */
async function limitHit(deps: AdminDeps, ctx: RequestContext, what: string, message: string) {
  await platformAudit(deps.billing, ctx, {
    action: 'mfa_recovery.limit_hit',
    target: { kind: 'mfa_recovery', id: 'none' },
    diff: { limit: what },
  });
  deps.log?.warn({ limit: what }, 'mfa recovery limit hit');
  throw new AppError('RATE_LIMITED', message);
}

export async function requestMfaRecovery(deps: AdminDeps, input: unknown) {
  const { ctx, admin } = adminOnly(deps, true);
  const d = parse(requestInput, input);
  const id = identity(deps);
  const now = deps.now();

  const sinceDay = new Date(now.getTime() - DAY_MS);
  const mine = await deps.admin.MfaRecovery.countDocuments({
    requestedBy: admin.userId,
    requestedAt: trusted({ $gte: sinceDay }) as unknown as Date,
  });
  if (mine >= MFA_RECOVERY_REQUESTS_PER_ADMIN_PER_DAY) {
    await limitHit(
      deps,
      ctx,
      'admin_daily',
      'Too many recovery requests today. Ask another administrator.',
    );
  }

  const failed = await deps.core.PlatformAuditLog.countDocuments({
    action: 'mfa_recovery.lookup_failed',
    'actor.id': admin.userId,
    at: trusted({ $gte: sinceDay }),
  } as never);
  if (failed >= MFA_RECOVERY_FAILED_LOOKUPS_PER_ADMIN_PER_DAY) {
    await limitHit(
      deps,
      ctx,
      'admin_lookups',
      'Too many unmatched lookups today. Ask another administrator.',
    );
  }

  const user = await id.findUserByEmail(d.email);
  // 6a-S04: one answer for every ineligible case (unknown, not an owner, self, platform admin,
  // no two-factor), and each miss is audited with a masked address and counted.
  const owned = user ? await ownedOrganizations(deps, user.userId) : [];
  if (
    !user ||
    owned.length === 0 ||
    user.userId === admin.userId ||
    !user.mfaEnabled ||
    (await isPlatformAdmin(deps, user.userId))
  ) {
    await platformAudit(deps.billing, ctx, {
      action: 'mfa_recovery.lookup_failed',
      target: { kind: 'mfa_recovery', id: 'none' },
      diff: { email: maskEmail(d.email) },
    });
    throw new AppError('NOT_FOUND', NO_ELIGIBLE_OWNER);
  }
  const windowStart = new Date(now.getTime() - MFA_RECOVERY_COOLDOWN_MS);
  const recent = await deps.admin.MfaRecovery.exists({
    targetUserId: user.userId,
    status: 'completed',
    completedAt: trusted({ $gte: windowStart }),
  });
  if (recent) {
    await limitHit(
      deps,
      ctx,
      'target_cooldown',
      'This account was recovered recently. Escalate before another reset.',
    );
  }
  // 6a-S03: per person, whatever the outcome; an owner's own cancellation needs escalation.
  const history = await deps.admin.MfaRecovery.find(
    { targetUserId: user.userId, requestedAt: trusted({ $gte: windowStart }) },
    { closeReason: 1 },
  ).lean();
  if (history.some((h) => h.closeReason === OWNER_CANCELLED)) {
    await limitHit(
      deps,
      ctx,
      'target_owner_cancelled',
      'The owner cancelled a recent reset. Escalate and contact the owner on a channel on file.',
    );
  }
  if (history.length >= MFA_RECOVERY_REQUESTS_PER_PERSON) {
    await limitHit(
      deps,
      ctx,
      'target_requests',
      'Too many recent requests for this person. Escalate.',
    );
  }
  const admins = await deps.admin.PlatformAdmin.countDocuments({ status: 'active' });
  if (admins < 2) {
    throw new AppError(
      'CONFLICT',
      'A second administrator is required to approve a recovery. See the emergency procedure.',
    );
  }

  const record = {
    _id: new Types.ObjectId(),
    targetUserId: user.userId,
    organizationIds: owned,
    reason: d.reason,
    ticketRef: d.ticketRef,
    identityChecks: d.identityChecks,
    evidenceRef: d.evidenceRef,
    status: 'pending_approval' as const,
    activeKey: user.userId,
    requestedBy: admin.userId,
    requestedAt: now,
    approvalDeadline: new Date(now.getTime() + MFA_RECOVERY_APPROVAL_WINDOW_MS),
  };
  try {
    await withTxn(deps.conn, async (session) => {
      await deps.admin.MfaRecovery.create([record], { session });
      await auditEverywhere(
        deps,
        ctx,
        record,
        {
          action: 'mfa_recovery.requested',
          diff: { ticketRef: d.ticketRef, identityChecks: d.identityChecks.join(',') },
          reason: d.reason,
        },
        session,
      );
      await queueAccountEmail(
        deps.outbox,
        session,
        {
          userId: user.userId,
          kind: 'mfa_recovery_requested',
          dedupKey: `mfa-recovery:${record._id.toString()}:requested`,
        },
        now,
      );
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      throw new AppError('CONFLICT', 'A recovery for this account is already open');
    }
    throw err;
  }
  return { id: record._id.toString(), status: record.status };
}

/**
 * A different admin approves (the reset is scheduled after the delay) or rejects; the
 * requester can withdraw. Expired requests cannot be approved.
 */
export async function decideMfaRecovery(
  deps: AdminDeps,
  input: { id: string; approve: boolean; reason: string },
) {
  const { ctx, admin } = adminOnly(deps, true);
  const id = parse(oid, input.id);
  const why = parse(reason, input.reason);
  const now = deps.now();
  const r = await deps.admin.MfaRecovery.findById(id).lean();
  if (!r || r.status !== 'pending_approval')
    throw new AppError('NOT_FOUND', 'Pending recovery not found');
  if (r.approvalDeadline.getTime() <= now.getTime()) {
    await expireMfaRecoveries(deps, { only: r._id });
    throw new AppError('CONFLICT', 'This recovery request has expired');
  }
  const own = r.requestedBy === admin.userId;
  if (input.approve) {
    if (own) throw new AppError('FORBIDDEN', 'A second administrator must approve this recovery');
    if (r.targetUserId === admin.userId) throw new AppError('FORBIDDEN', 'Not allowed');
    if (!(await isPlatformAdmin(deps, r.requestedBy))) {
      throw new AppError(
        'CONFLICT',
        'The requesting administrator no longer has access. Reject it.',
      );
    }
  }
  const effectiveAt = new Date(now.getTime() + deps.mfaRecoveryDelayMs);
  const status = input.approve ? 'scheduled' : own ? 'cancelled' : 'rejected';
  await withTxn(deps.conn, async (session) => {
    const res = await deps.admin.MfaRecovery.updateOne(
      {
        _id: id,
        status: 'pending_approval',
        approvalDeadline: trusted({ $gt: now }),
      },
      input.approve
        ? {
            $set: {
              status,
              approvedBy: admin.userId,
              approvedAt: now,
              approvalReason: why,
              effectiveAt,
            },
          }
        : {
            $set: { status, closedBy: admin.userId, closedAt: now, closeReason: why },
            $unset: { activeKey: '' },
          },
      { session },
    );
    if (res.modifiedCount !== 1)
      throw new AppError('CONFLICT', 'This recovery was already decided');
    await auditEverywhere(
      deps,
      ctx,
      r,
      {
        action: `mfa_recovery.${status === 'scheduled' ? 'approved' : status}`,
        diff: input.approve ? { effectiveAt: effectiveAt.toISOString() } : {},
        reason: why,
      },
      session,
    );
    if (input.approve) {
      await enqueue(
        deps.outbox,
        session,
        {
          type: 'admin.mfa_recovery_apply',
          dedupKey: `mfa-recovery-apply:${id.toString()}`,
          payload: { recoveryId: id.toString() },
          availableAt: effectiveAt,
        },
        now,
      );
    }
    await queueAccountEmail(
      deps.outbox,
      session,
      {
        userId: r.targetUserId,
        kind: input.approve ? 'mfa_recovery_scheduled' : 'mfa_recovery_cancelled',
        data: input.approve
          ? { effectiveAt: effectiveAt.toISOString().slice(0, 16).replace('T', ' ') }
          : {},
        dedupKey: `mfa-recovery:${id.toString()}:${status}`,
      },
      now,
    );
  });
  return { status, effectiveAt: input.approve ? effectiveAt.toISOString() : null };
}

async function closeOpen(
  deps: AdminDeps,
  ctx: RequestContext,
  r: MfaRecoveryDoc,
  by: string,
  why: string,
) {
  const now = deps.now();
  await withTxn(deps.conn, async (session) => {
    const res = await deps.admin.MfaRecovery.updateOne(
      {
        _id: r._id,
        status: trusted({ $in: ['pending_approval', 'scheduled'] }) as unknown as 'scheduled',
      },
      {
        $set: { status: 'cancelled', closedBy: by, closedAt: now, closeReason: why },
        $unset: { activeKey: '' },
      },
      { session },
    );
    if (res.modifiedCount !== 1) throw new AppError('CONFLICT', 'This recovery is no longer open');
    await auditEverywhere(deps, ctx, r, { action: 'mfa_recovery.cancelled', reason: why }, session);
    await queueAccountEmail(
      deps.outbox,
      session,
      {
        userId: r.targetUserId,
        kind: 'mfa_recovery_cancelled',
        dedupKey: `mfa-recovery:${r._id.toString()}:cancelled`,
      },
      now,
    );
  });
}

/** Any admin may stop an open (pending or scheduled) recovery. */
export async function cancelMfaRecovery(deps: AdminDeps, input: { id: string; reason: string }) {
  const { ctx, admin } = adminOnly(deps, true);
  const id = parse(oid, input.id);
  const why = parse(reason, input.reason);
  const r = await deps.admin.MfaRecovery.findById(id).lean();
  if (!r || !['pending_approval', 'scheduled'].includes(r.status))
    throw new AppError('NOT_FOUND', 'Open recovery not found');
  await closeOpen(deps, ctx, r, admin.userId, why);
  return { status: 'cancelled' as const };
}

function signedInUser() {
  const ctx = currentContext();
  if (!ctx || ctx.actor.kind !== 'user') throw new AppError('UNAUTHENTICATED', 'Sign in required');
  return { ctx, userId: ctx.actor.userId };
}

/** The signed-in person's open recovery, if any (Account security page). */
export async function myOpenMfaRecovery(deps: AdminDeps) {
  const { userId } = signedInUser();
  const r = await deps.admin.MfaRecovery.findOne({ activeKey: userId }).lean();
  if (!r) {
    // A reset this person cancelled in the last 10 minutes: the page confirms it.
    const mine = await deps.admin.MfaRecovery.exists({
      targetUserId: userId,
      status: 'cancelled',
      closedBy: userId,
      closedAt: trusted({ $gte: new Date(deps.now().getTime() - 10 * 60_000) }),
    });
    return mine
      ? {
          id: mine._id.toString(),
          status: 'cancelled' as const,
          requestedAt: null,
          effectiveAt: null,
        }
      : null;
  }
  return {
    id: r._id.toString(),
    status: r.status,
    requestedAt: r.requestedAt.toISOString(),
    effectiveAt: r.effectiveAt?.toISOString() ?? null,
  };
}

/**
 * The owner stops a recovery they did not ask for (no admin involvement needed). 6a-S02: this
 * needs re-authentication, so someone holding only a stolen signed-in device cannot block it.
 */
export async function cancelMyMfaRecovery(deps: AdminDeps) {
  const { ctx, userId } = signedInUser();
  const reauthAt = ctx.actor.kind === 'user' ? ctx.actor.reauthAt : undefined;
  if (!reauthAt || deps.now().getTime() - reauthAt.getTime() > REAUTH_WINDOW_MS) {
    throw new AppError('REAUTH_REQUIRED', 'Please confirm your password and code to continue');
  }
  const r = await deps.admin.MfaRecovery.findOne({ activeKey: userId }).lean();
  if (!r) throw new AppError('NOT_FOUND', 'No open recovery request');
  await closeOpen(deps, ctx, r, userId, OWNER_CANCELLED);
  deps.log?.warn({ recoveryId: r._id.toString() }, 'mfa recovery cancelled by its owner');
  return { status: 'cancelled' as const };
}

export async function listMfaRecoveries(deps: AdminDeps) {
  const { admin } = adminOnly(deps, false);
  const rows = await deps.admin.MfaRecovery.find({}).sort({ requestedAt: -1 }).limit(100).lean();
  const now = deps.now().getTime();
  const out = [];
  for (const r of rows) {
    const pending = r.status === 'pending_approval' && r.approvalDeadline.getTime() > now;
    out.push({
      id: r._id.toString(),
      target: maskEmail(deps.identity ? await deps.identity.emailOf(r.targetUserId) : null),
      organizations: r.organizationIds.length,
      ticketRef: r.ticketRef,
      reason: r.reason,
      identityChecks: r.identityChecks,
      status: r.status,
      requestedBy: r.requestedBy,
      requestedAt: r.requestedAt.toISOString(),
      approvalDeadline: r.approvalDeadline.toISOString(),
      approvedBy: r.approvedBy ?? null,
      effectiveAt: r.effectiveAt?.toISOString() ?? null,
      completedAt: r.completedAt?.toISOString() ?? null,
      closeReason: r.closeReason ?? null,
      canApprove: pending && r.requestedBy !== admin.userId,
      canWithdraw: pending && r.requestedBy === admin.userId,
      canCancel: r.status === 'scheduled' || pending,
    });
  }
  return out;
}

/** Worker: applies a scheduled recovery once it is due (idempotent; cancelled ones are skipped). */
export async function applyMfaRecovery(deps: AdminDeps, recoveryId: string) {
  if (!Types.ObjectId.isValid(recoveryId)) return 'invalid' as const;
  const now = deps.now();
  const r = await deps.admin.MfaRecovery.findById(recoveryId).lean();
  if (!r || (r.status !== 'scheduled' && r.status !== 'applying')) return 'skipped' as const;
  if (!r.effectiveAt || r.effectiveAt.getTime() > now.getTime()) {
    throw new Error('recovery is not due yet'); // retried later by the outbox
  }
  const ctx: RequestContext = {
    actor: { kind: 'system', job: 'membership-directory' },
    correlationId: `mfa-recovery:${recoveryId}`,
  };
  if (r.status === 'scheduled') {
    // Still an owner, not an admin, and both approving admins still active (6a-S05).
    const owned = await runWithContext(ctx, () => ownedOrganizations(deps, r.targetUserId));
    const approversActive =
      (await deps.admin.PlatformAdmin.countDocuments({
        userId: trusted({ $in: [r.requestedBy, r.approvedBy ?? ''] }),
        status: 'active',
      } as never)) === 2;
    if (owned.length === 0 || (await isPlatformAdmin(deps, r.targetUserId)) || !approversActive) {
      try {
        await runWithContext(ctx, () =>
          closeOpen(
            deps,
            ctx,
            r,
            'system',
            approversActive
              ? 'Target is no longer eligible'
              : 'An approving administrator is no longer active',
          ),
        );
      } catch (err) {
        if (!(err instanceof AppError && err.code === 'CONFLICT')) throw err;
      }
      return 'cancelled' as const;
    }
    // 6a-S01: claim the record before any side effect. A cancel that lands first wins (this
    // update then matches nothing); once claimed, `closeOpen` can no longer match it.
    const claim = await deps.admin.MfaRecovery.updateOne(
      { _id: r._id, status: 'scheduled', effectiveAt: trusted({ $lte: now }) },
      { $set: { status: 'applying' } },
    );
    if (claim.modifiedCount !== 1) return 'skipped' as const;
  }
  // Idempotent per recovery, so a retry of a claimed record after a crash is safe.
  await identity(deps).resetMfaForRecovery(r.targetUserId, recoveryId);
  await withTxn(deps.conn, async (session) => {
    const res = await deps.admin.MfaRecovery.updateOne(
      { _id: r._id, status: 'applying' },
      { $set: { status: 'completed', completedAt: now }, $unset: { activeKey: '' } },
      { session },
    );
    if (res.modifiedCount !== 1) return;
    await auditEverywhere(
      deps,
      ctx,
      r,
      {
        action: 'mfa_recovery.completed',
        diff: { sessionsRevoked: true, backupCodesRevoked: true, reenrolmentRequired: true },
      },
      session,
    );
    await queueAccountEmail(
      deps.outbox,
      session,
      {
        userId: r.targetUserId,
        kind: 'mfa_recovery_completed',
        dedupKey: `mfa-recovery:${recoveryId}:completed`,
      },
      now,
    );
  });
  return 'completed' as const;
}

/** Worker: pending requests without a second approval expire (audited; the owner is told). */
export async function expireMfaRecoveries(
  deps: AdminDeps,
  opts: { only?: Types.ObjectId } = {},
): Promise<number> {
  const now = deps.now();
  const due = await deps.admin.MfaRecovery.find({
    ...(opts.only ? { _id: opts.only } : {}),
    status: 'pending_approval',
    approvalDeadline: trusted({ $lte: now }) as unknown as Date,
  })
    .limit(200)
    .lean();
  const ctx: RequestContext = {
    actor: { kind: 'system', job: 'scheduler' },
    correlationId: `mfa-recovery-expiry:${now.getTime()}`,
  };
  let n = 0;
  for (const r of due) {
    const done = await withTxn(deps.conn, async (session) => {
      const res = await deps.admin.MfaRecovery.updateOne(
        {
          _id: r._id,
          status: 'pending_approval',
          approvalDeadline: trusted({ $lte: now }),
        },
        {
          $set: { status: 'expired', closedAt: now, closeReason: 'No second approval in time' },
          $unset: { activeKey: '' },
        },
        { session },
      );
      if (res.modifiedCount !== 1) return false;
      await auditEverywhere(deps, ctx, r, { action: 'mfa_recovery.expired' }, session);
      await queueAccountEmail(
        deps.outbox,
        session,
        {
          userId: r.targetUserId,
          kind: 'mfa_recovery_cancelled',
          dedupKey: `mfa-recovery:${r._id.toString()}:expired`,
        },
        now,
      );
      return true;
    });
    if (done) n += 1;
  }
  return n;
}

/** Ops overview counters (abuse monitoring). */
export async function mfaRecoveryStats(deps: AdminDeps) {
  const since = new Date(deps.now().getTime() - DAY_MS);
  const [open, completed24h] = await Promise.all([
    deps.admin.MfaRecovery.countDocuments({
      activeKey: trusted({ $type: 'string' }) as unknown as string,
    }),
    deps.admin.MfaRecovery.countDocuments({
      status: 'completed',
      completedAt: trusted({ $gte: since }) as unknown as Date,
    }),
  ]);
  const limitHits24h = await deps.core.PlatformAuditLog.countDocuments({
    action: 'mfa_recovery.limit_hit',
    at: trusted({ $gte: since }) as unknown as Date,
  } as never);
  return { open, completed24h, limitHits24h };
}

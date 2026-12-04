import { trusted, withTxn } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import { createHash } from 'node:crypto';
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
  type MfaRecoveryLimits,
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
/** Per-person window: completed resets, owner cancellations and request counts (D-065). */
export const MFA_RECOVERY_COOLDOWN_MS = 30 * 24 * 3600_000;
/** An escalation must be decided, then used, within this window. */
export const MFA_ESCALATION_WINDOW_MS = 24 * 3600_000;

export const MFA_RECOVERY_DEFAULT_LIMITS: Readonly<MfaRecoveryLimits> = Object.freeze({
  requestsPerAdminPerDay: 3,
  failedLookupsPerAdminPerDay: 5,
  requestsPerPersonPer30Days: 3,
  evidenceRetentionDays: 30,
});
export function recoveryLimits(deps: AdminDeps): MfaRecoveryLimits {
  return { ...MFA_RECOVERY_DEFAULT_LIMITS, ...(deps.mfaRecoveryLimits ?? {}) };
}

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

export function hashEmail(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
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
  const limits = recoveryLimits(deps);
  // D-065: a limit can be passed once with an approved escalation for this email, requested by
  // this admin and approved by another. It is claimed in the same transaction as the request.
  const emailHash = hashEmail(d.email);
  let escalationId: Types.ObjectId | undefined;
  const hit = async (what: string, message: string) => {
    if (escalationId) return;
    const e = await deps.admin.MfaRecoveryEscalation.findOne({
      emailHash,
      requestedBy: admin.userId,
      status: 'approved',
      expiresAt: trusted({ $gt: now }) as unknown as Date,
    }).lean();
    if (e) {
      escalationId = e._id;
      deps.log?.info({ limit: what, escalationId: e._id.toString() }, 'mfa recovery escalated');
      return;
    }
    await limitHit(
      deps,
      ctx,
      what,
      `${message} If the request is legitimate, ask for an escalation (a second administrator approves it).`,
    );
  };

  const sinceDay = new Date(now.getTime() - DAY_MS);
  const mine = await deps.admin.MfaRecovery.countDocuments({
    requestedBy: admin.userId,
    requestedAt: trusted({ $gte: sinceDay }) as unknown as Date,
  });
  if (mine >= limits.requestsPerAdminPerDay) {
    await hit('admin_daily', 'Too many recovery requests today. Ask another administrator.');
  }

  const failed = await deps.core.PlatformAuditLog.countDocuments({
    action: 'mfa_recovery.lookup_failed',
    'actor.id': admin.userId,
    at: trusted({ $gte: sinceDay }),
  } as never);
  if (failed >= limits.failedLookupsPerAdminPerDay) {
    await hit('admin_lookups', 'Too many unmatched lookups today. Ask another administrator.');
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
    await hit(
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
    await hit(
      'target_owner_cancelled',
      'The owner cancelled a recent reset. Escalate and contact the owner on a channel on file.',
    );
  }
  if (history.length >= limits.requestsPerPersonPer30Days) {
    await hit('target_requests', 'Too many recent requests for this person. Escalate.');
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
    ...(escalationId ? { escalationId } : {}),
  };
  try {
    await withTxn(deps.conn, async (session) => {
      if (escalationId) {
        const used = await deps.admin.MfaRecoveryEscalation.updateOne(
          { _id: escalationId, status: 'approved', expiresAt: trusted({ $gt: now }) },
          { $set: { status: 'used', usedAt: now, usedByRecoveryId: record._id } },
          { session },
        );
        if (used.modifiedCount !== 1) {
          throw new AppError('CONFLICT', 'The escalation was already used or has expired');
        }
      }
      await deps.admin.MfaRecovery.create([record], { session });
      await auditEverywhere(
        deps,
        ctx,
        record,
        {
          action: 'mfa_recovery.requested',
          diff: {
            ticketRef: d.ticketRef,
            identityChecks: d.identityChecks.join(','),
            ...(escalationId ? { escalationId: escalationId.toString() } : {}),
          },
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
      evidenceDueAt: evidenceDueAt(deps, r)?.toISOString() ?? null,
      evidenceDeletedAt: r.evidenceDeletedAt?.toISOString() ?? null,
      evidenceOverdue:
        !r.evidenceDeletedAt && (evidenceDueAt(deps, r)?.getTime() ?? Infinity) <= now,
      escalated: !!r.escalationId,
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
  // D-064: closed cases whose ticket evidence is past its deletion date.
  const closed = await deps.admin.MfaRecovery.find(
    {
      activeKey: trusted({ $exists: false }),
      evidenceDeletedAt: trusted({ $exists: false }),
      status: trusted({
        $in: ['completed', 'cancelled', 'rejected', 'expired'],
      }) as unknown as 'completed',
    },
    { completedAt: 1, closedAt: 1 },
  ).lean();
  const nowMs = deps.now().getTime();
  const evidenceOverdue = closed.filter(
    (r) => (evidenceDueAt(deps, r)?.getTime() ?? Infinity) <= nowMs,
  ).length;
  return { open, completed24h, limitHits24h, evidenceOverdue, limits: recoveryLimits(deps) };
}

// ---------------------------------------------------------------- escalations (D-065)

const escalationInput = z.strictObject({
  email: z
    .email()
    .max(254)
    .transform((v) => v.trim().toLowerCase()),
  ticketRef,
  reason,
});

/**
 * D-065: an administrator asks for a one-time exception to the recovery limits for one email.
 * Another administrator must approve it; it is then usable once, by the requester, for 24 h.
 * Nothing about the account is revealed here (the email is stored hashed and masked).
 */
export async function requestMfaEscalation(deps: AdminDeps, input: unknown) {
  const { ctx, admin } = adminOnly(deps, true);
  const d = parse(escalationInput, input);
  const now = deps.now();
  const recent = await deps.admin.MfaRecoveryEscalation.countDocuments({
    requestedBy: admin.userId,
    requestedAt: trusted({ $gte: new Date(now.getTime() - DAY_MS) }) as unknown as Date,
  });
  if (recent >= recoveryLimits(deps).requestsPerAdminPerDay) {
    await limitHit(deps, ctx, 'escalations_daily', 'Too many escalation requests today.');
  }
  const doc = {
    _id: new Types.ObjectId(),
    emailHash: hashEmail(d.email),
    emailMasked: maskEmail(d.email),
    ticketRef: d.ticketRef,
    reason: d.reason,
    status: 'pending_approval' as const,
    requestedBy: admin.userId,
    requestedAt: now,
    expiresAt: new Date(now.getTime() + MFA_ESCALATION_WINDOW_MS),
  };
  await withTxn(deps.conn, async (session) => {
    await deps.admin.MfaRecoveryEscalation.create([doc], { session });
    await platformAudit(
      deps.billing,
      ctx,
      {
        action: 'mfa_recovery.escalation_requested',
        target: { kind: 'mfa_recovery_escalation', id: doc._id.toString() },
        diff: { email: doc.emailMasked, ticketRef: d.ticketRef },
        reason: d.reason,
      },
      session,
    );
  });
  deps.log?.warn({ escalationId: doc._id.toString() }, 'mfa recovery escalation requested');
  return { id: doc._id.toString(), status: doc.status };
}

export async function decideMfaEscalation(
  deps: AdminDeps,
  input: { id: string; approve: boolean; reason: string },
) {
  const { ctx, admin } = adminOnly(deps, true);
  const id = parse(oid, input.id);
  const why = parse(reason, input.reason);
  const now = deps.now();
  const e = await deps.admin.MfaRecoveryEscalation.findById(id).lean();
  if (!e || e.status !== 'pending_approval' || e.expiresAt.getTime() <= now.getTime()) {
    throw new AppError('NOT_FOUND', 'Pending escalation not found');
  }
  if (e.requestedBy === admin.userId) {
    throw new AppError('FORBIDDEN', 'Another administrator must decide this escalation');
  }
  const status = input.approve ? ('approved' as const) : ('rejected' as const);
  await withTxn(deps.conn, async (session) => {
    const r = await deps.admin.MfaRecoveryEscalation.updateOne(
      { _id: id, status: 'pending_approval', expiresAt: trusted({ $gt: now }) },
      {
        $set: {
          status,
          decidedBy: admin.userId,
          decidedAt: now,
          decisionReason: why,
          ...(input.approve
            ? { expiresAt: new Date(now.getTime() + MFA_ESCALATION_WINDOW_MS) }
            : {}),
        },
      },
      { session },
    );
    if (r.modifiedCount !== 1)
      throw new AppError('CONFLICT', 'This escalation was already decided');
    await platformAudit(
      deps.billing,
      ctx,
      {
        action: input.approve
          ? 'mfa_recovery.escalation_approved'
          : 'mfa_recovery.escalation_rejected',
        target: { kind: 'mfa_recovery_escalation', id: id.toString() },
        diff: { email: e.emailMasked, ticketRef: e.ticketRef, requestedBy: e.requestedBy },
        reason: why,
      },
      session,
    );
  });
  return { status };
}

export async function listMfaEscalations(deps: AdminDeps) {
  const { admin } = adminOnly(deps, false);
  const now = deps.now().getTime();
  const rows = await deps.admin.MfaRecoveryEscalation.find({})
    .sort({ requestedAt: -1 })
    .limit(50)
    .lean();
  return rows.map((e) => {
    const live = e.expiresAt.getTime() > now;
    return {
      id: e._id.toString(),
      email: e.emailMasked,
      ticketRef: e.ticketRef,
      reason: e.reason,
      status: live || e.status === 'used' || e.status === 'rejected' ? e.status : 'expired',
      requestedBy: e.requestedBy,
      requestedAt: e.requestedAt.toISOString(),
      decidedBy: e.decidedBy ?? null,
      expiresAt: e.expiresAt.toISOString(),
      canDecide: e.status === 'pending_approval' && live && e.requestedBy !== admin.userId,
    };
  });
}

// ---------------------------------------------------------------- evidence retention (D-064)

/** When the ticket evidence of a closed case must be deleted (closure + retention period). */
export function evidenceDueAt(
  deps: AdminDeps,
  r: Pick<MfaRecoveryDoc, 'completedAt' | 'closedAt'>,
): Date | null {
  const closed = r.completedAt ?? r.closedAt;
  if (!closed) return null;
  return new Date(closed.getTime() + recoveryLimits(deps).evidenceRetentionDays * DAY_MS);
}

/**
 * D-064: staff confirm they deleted the evidence from the ticket system. The record keeps only
 * non-sensitive audit data; the evidence reference is replaced.
 */
export async function confirmEvidenceDeleted(deps: AdminDeps, input: { id: string }) {
  const { ctx, admin } = adminOnly(deps, true);
  const id = parse(oid, input.id);
  const now = deps.now();
  const r = await deps.admin.MfaRecovery.findById(id).lean();
  if (!r || r.activeKey || r.status === 'applying' || r.evidenceDeletedAt) {
    throw new AppError('NOT_FOUND', 'No closed case with evidence to delete');
  }
  await withTxn(deps.conn, async (session) => {
    const res = await deps.admin.MfaRecovery.updateOne(
      { _id: id, evidenceDeletedAt: trusted({ $exists: false }) },
      {
        $set: {
          evidenceDeletedAt: now,
          evidenceDeletedBy: admin.userId,
          evidenceRef: `deleted ${now.toISOString().slice(0, 10)}`,
        },
      },
      { session },
    );
    if (res.modifiedCount !== 1) throw new AppError('CONFLICT', 'Already recorded');
    await auditEverywhere(
      deps,
      ctx,
      r,
      { action: 'mfa_recovery.evidence_deleted', diff: { ticketRef: r.ticketRef } },
      session,
    );
  });
  return { deleted: true };
}

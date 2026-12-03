import { AppError } from '@spectra/shared-types';
import type { ClientSession, Types } from 'mongoose';
import type { AuditEvent } from '../audit';
import { REAUTH_WINDOW_MS } from '../authz/policy';
import type { Actor, RequestContext } from '../context';
import type { BillingDeps } from './wallet';

type PlatformAdmin = Extract<Actor, { kind: 'platform_admin' }>;

/**
 * Platform-admin gate for billing operations (pricing, refund decisions). The admin console and
 * its sign-in arrive in 5i; until then these service functions are exercised by tests only.
 * MFA is always required; money-moving decisions also need re-auth within 5 minutes (AUTH-010).
 */
export function assertPlatformAdmin(
  ctx: RequestContext | undefined,
  opts: { reauth?: boolean; now?: Date } = {},
): PlatformAdmin {
  if (!ctx || ctx.actor.kind !== 'platform_admin') {
    throw new AppError('FORBIDDEN', 'Platform administrators only');
  }
  if (!ctx.actor.mfaVerified)
    throw new AppError('MFA_REQUIRED', 'Two-factor authentication required');
  if (opts.reauth) {
    const now = (opts.now ?? new Date()).getTime();
    if (!ctx.actor.reauthAt || now - ctx.actor.reauthAt.getTime() > REAUTH_WINDOW_MS) {
      throw new AppError('REAUTH_REQUIRED', 'Please confirm your password and code to continue');
    }
  }
  return ctx.actor;
}

/** The admin's context narrowed to one organization (the tenant guard scopes every query). */
export function adminTenantContext(
  ctx: RequestContext,
  organizationId: Types.ObjectId,
): RequestContext {
  return {
    ...ctx,
    // Placeholder role: assertCan accepts users only, so this never grants tenant permissions.
    tenant: { organizationId, role: 'support_agent', membershipId: organizationId },
  };
}

export async function platformAudit(
  deps: BillingDeps,
  ctx: RequestContext,
  event: AuditEvent & { organizationId?: Types.ObjectId },
  session?: ClientSession,
): Promise<void> {
  const actor =
    ctx.actor.kind === 'system'
      ? { type: 'system', id: ctx.actor.job }
      : { type: ctx.actor.kind, id: ctx.actor.userId };
  await deps.core.PlatformAuditLog.create(
    [
      {
        ...(event.organizationId ? { organizationId: event.organizationId } : {}),
        actor,
        action: event.action,
        target: event.target,
        ...(event.diff ? { diff: event.diff } : {}),
        ...(event.reason ? { reason: event.reason } : {}),
        correlationId: ctx.correlationId,
        at: deps.now(),
      },
    ],
    session ? { session } : {},
  );
}

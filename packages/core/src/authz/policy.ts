import { AppError } from '@spectra/shared-types';
import type { Actor, RequestContext, TenantContext } from '../context';
import { decide, type Action } from './matrix';
import { MFA_REQUIRED_ROLES } from './roles';

const SUSPENDED_EXTRA = new Set<string>([
  'wallet.view_balance',
  'wallet.view_ledger',
  'wallet.recharge',
  'wallet.request_refund',
  'subscription.pay',
  'reports.export',
  'org.data_export',
  // Safety, privacy and billing duties continue while suspended (5i review; CONFIRM WITH CLIENT).
  'members.manage',
  'contacts.record_opt_out',
  'contacts.erase',
  'org.delete',
  'subscription.cancel',
  'wallet.low_balance_threshold',
]);
function SUSPENDED_ALLOWED(action: Action): boolean {
  return action.endsWith('.view') || SUSPENDED_EXTRA.has(action);
}

/** Re-auth window for sensitive actions (AUTH-010). */
export const REAUTH_WINDOW_MS = 5 * 60 * 1000;

/** Constraint checks supplied by the calling service for ⚙ cells (e.g. manageable_role). */
export type ConstraintChecks = Partial<Record<string, () => boolean>>;

export interface AssertOptions {
  constraints?: ConstraintChecks;
  /** Action requires password + MFA within the last 5 minutes (AUTH-010). */
  reauth?: boolean;
  now?: Date;
}

/**
 * Central tenant authorization (SEC-001). Deny by default. Throws:
 * UNAUTHENTICATED (401) · MFA_REQUIRED / REAUTH_REQUIRED / FORBIDDEN (403).
 * Objects outside the tenant must already have been turned into NOT_FOUND (404) by
 * tenant-scoped loading before this is called.
 */
export function assertCan(
  ctx: RequestContext | undefined,
  action: Action,
  opts: AssertOptions = {},
): { actor: Extract<Actor, { kind: 'user' }>; tenant: TenantContext } {
  if (!ctx || ctx.actor.kind !== 'user') {
    throw new AppError('UNAUTHENTICATED', 'Sign in required');
  }
  const { actor, tenant } = ctx;
  if (!tenant) throw new AppError('FORBIDDEN', 'No active organization');

  if ((MFA_REQUIRED_ROLES.has(tenant.role) || tenant.requireMfaForAll) && !actor.mfaVerified) {
    throw new AppError('MFA_REQUIRED', 'Two-factor authentication is required for your role');
  }

  // TEN-009: a suspended organization keeps read access and its billing pages only.
  if (tenant.organizationStatus === 'suspended' && !SUSPENDED_ALLOWED(action)) {
    throw new AppError(
      'FORBIDDEN',
      'This organization is suspended. You can view data and manage billing only.',
      { action, suspended: true },
    );
  }

  const decision = decide(tenant.role, action);
  if (decision.kind === 'deny') {
    throw new AppError('FORBIDDEN', 'You do not have permission to do this', { action });
  }
  if (decision.kind === 'constraint') {
    const check = opts.constraints?.[decision.name];
    if (!check?.()) {
      throw new AppError('FORBIDDEN', 'You do not have permission to do this', {
        action,
        constraint: decision.name,
      });
    }
  }

  if (opts.reauth) {
    const now = (opts.now ?? new Date()).getTime();
    if (!actor.reauthAt || now - actor.reauthAt.getTime() > REAUTH_WINDOW_MS) {
      throw new AppError('REAUTH_REQUIRED', 'Please confirm your password and code to continue');
    }
  }
  return { actor, tenant };
}

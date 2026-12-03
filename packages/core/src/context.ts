import { AsyncLocalStorage } from 'node:async_hooks';
import type { Types } from 'mongoose';
import type { Role } from './authz/roles';

/**
 * Request/job context (LLD §2). Built only from server-side sources (session, API key,
 * job definition); never from client-supplied tenant IDs (TEN-002).
 */
export type Actor =
  | {
      kind: 'user';
      userId: string;
      sessionId: string;
      emailVerified: boolean;
      mfaVerified: boolean;
      reauthAt?: Date;
    }
  | {
      kind: 'platform_admin';
      userId: string;
      sessionId: string;
      mfaVerified: boolean;
      reauthAt?: Date;
    }
  | { kind: 'system'; job: string };

export interface TenantContext {
  organizationId: Types.ObjectId;
  role: Role;
  membershipId: Types.ObjectId;
  /** Org policy "require MFA for all members" (AUTH-004). */
  requireMfaForAll?: boolean;
  /** TEN-009: a suspended organization is read-only (plus billing). */
  organizationStatus?: string;
}

export interface RequestContext {
  actor: Actor;
  tenant?: TenantContext;
  correlationId: string;
  /** Client IP and user agent for audit records (AUDIT-001); never used for authorization. */
  ip?: string;
  userAgent?: string;
}

/**
 * Context for a system job acting inside one organization (webhook processing, queued work).
 * The tenant guard scopes every query to `organizationId`. System actors never pass `assertCan`
 * (it accepts users only), so the role below is a placeholder, never an authorization grant.
 */
export function systemTenantContext(
  job: string,
  organizationId: Types.ObjectId,
  correlationId: string,
): RequestContext {
  return {
    actor: { kind: 'system', job },
    tenant: { organizationId, role: 'support_agent', membershipId: organizationId },
    correlationId,
  };
}

/**
 * One process-wide store, even when bundlers load this module more than once (Next.js can
 * bundle route handlers and server actions separately). Otherwise a context set by one copy
 * would be invisible to the tenant guard registered by another (found in 5c E2E).
 */
const STORE_KEY = Symbol.for('spectra.core.requestContext');
const g = globalThis as unknown as Record<symbol, AsyncLocalStorage<RequestContext> | undefined>;
if (!g[STORE_KEY]) {
  // Defined once, non-writable: other code cannot swap the store to forge a context (C5c-11).
  Object.defineProperty(globalThis, STORE_KEY, {
    value: new AsyncLocalStorage<RequestContext>(),
    writable: false,
    configurable: false,
    enumerable: false,
  });
}
const storage: AsyncLocalStorage<RequestContext> = g[STORE_KEY]!;

/**
 * Runs `fn` with the given context. The result is awaited *inside* the context: Mongoose
 * queries are lazy thenables, so returning `Model.find(...)` unawaited would otherwise
 * execute outside the context and bypass tenant checks (found in 5a testing).
 */
export function runWithContext<T>(ctx: RequestContext, fn: () => T | PromiseLike<T>): Promise<T> {
  return storage.run(ctx, async () => await fn());
}

export function currentContext(): RequestContext | undefined {
  return storage.getStore();
}

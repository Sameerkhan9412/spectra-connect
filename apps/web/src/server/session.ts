import 'server-only';
import { randomUUID } from 'node:crypto';
import {
  isPlatformAdmin,
  listMyOrganizations,
  MFA_REQUIRED_ROLES,
  resolveTenant,
  type RequestContext,
} from '@spectra/core';
import { mfaReenrolmentRequired } from '@spectra/auth';
import { headers } from 'next/headers';
import { getRuntime } from './runtime';

/** Session limits (AUTH-009, 5a F8). Tenant users: 12 h idle, 7 d absolute. */
export const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;
export const SESSION_ABSOLUTE_MS = 7 * 24 * 60 * 60 * 1000;

interface SessionStateDoc {
  sessionId: string;
  userId: string;
  activeOrganizationId?: string;
  reauthAt?: Date;
  lastSeenAt: Date;
}

export interface SessionInfo {
  sessionId: string;
  userId: string;
  email: string;
  name: string;
  emailVerified: boolean;
  twoFactorEnabled: boolean;
  createdAt: Date;
  /** Server-only: used to end the session row (never sent to the client). */
  token: string;
  state: SessionStateDoc | null;
}

/** Reads and validates the Better Auth session; enforces idle and absolute limits. */
/**
 * `touch: false` checks the session without counting it as activity (5g-S06: an open realtime
 * stream must not keep an idle session alive).
 */
export async function getSessionInfo(opts: { touch?: boolean } = {}): Promise<SessionInfo | null> {
  const rt = await getRuntime();
  const h = await headers();
  const result = await rt.auth.api.getSession({ headers: h });
  if (!result) return null;
  const { session, user } = result;
  const now = Date.now();
  const states = rt.db.collection<SessionStateDoc>('session_state');
  const state = await states.findOne({ sessionId: session.id });
  const lastSeen = (state?.lastSeenAt ?? new Date(session.createdAt)).getTime();
  const expired =
    now - new Date(session.createdAt).getTime() > SESSION_ABSOLUTE_MS ||
    now - lastSeen > SESSION_IDLE_MS;
  if (expired) {
    // 5b R3: delete the session row directly (no silently ignored revoke errors).
    const removed = await rt.db.collection('session').deleteOne({ token: session.token });
    if (removed.deletedCount !== 1)
      rt.log.warn({ reason: 'session_timeout' }, 'expired session row not found');
    await states.deleteOne({ sessionId: session.id });
    rt.log.info({ reason: 'session_timeout' }, 'session expired by guard');
    return null;
  }
  // Track activity at most once a minute to limit writes.
  if (opts.touch !== false && (!state || now - lastSeen > 60_000)) {
    await states.updateOne(
      { sessionId: session.id },
      { $set: { userId: user.id, lastSeenAt: new Date(now) } },
      { upsert: true },
    );
  }
  return {
    sessionId: session.id,
    userId: user.id,
    email: user.email,
    name: user.name,
    emailVerified: user.emailVerified,
    twoFactorEnabled: Boolean((user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled),
    createdAt: new Date(session.createdAt),
    token: session.token,
    state,
  };
}

function clientMeta(h: Headers, ipHeaders: string[]): { ip?: string; userAgent?: string } {
  // 5b R9: only headers the proxy is configured to set, and only single values (no spoofed chains).
  let ip: string | undefined;
  for (const name of ipHeaders) {
    const v = h.get(name)?.trim();
    if (v && !v.includes(',') && /^[0-9a-fA-F:.]{2,45}$/.test(v)) {
      ip = v;
      break;
    }
  }
  const ua = h.get('user-agent') ?? undefined;
  return { ...(ip ? { ip } : {}), ...(ua ? { userAgent: ua.slice(0, 300) } : {}) };
}

export type ContextResult =
  | { kind: 'anonymous' }
  | { kind: 'no-organization'; session: SessionInfo; ctx: RequestContext }
  | { kind: 'mfa-required'; session: SessionInfo; ctx: RequestContext }
  | { kind: 'ready'; session: SessionInfo; ctx: RequestContext; organizationStatus: string };

/**
 * Builds the server-side request context (LLD §2, TEN-002): user from the session, active
 * organization from server-side session state (never from the client), validated membership.
 */
export async function getRequestContext(opts: { touch?: boolean } = {}): Promise<ContextResult> {
  const session = await getSessionInfo(opts);
  if (!session) return { kind: 'anonymous' };
  const rt = await getRuntime();
  const h = await headers();
  const correlationId = randomUUID(); // server-generated (5b R9)
  const base: RequestContext = {
    actor: {
      kind: 'user',
      userId: session.userId,
      sessionId: session.sessionId,
      emailVerified: session.emailVerified,
      mfaVerified: session.twoFactorEnabled,
      ...(session.state?.reauthAt ? { reauthAt: session.state.reauthAt } : {}),
    },
    correlationId,
    ...clientMeta(h, rt.ipHeaders),
  };

  let resolved = session.state?.activeOrganizationId
    ? await resolveTenant(
        rt.tenancy,
        session.userId,
        session.state.activeOrganizationId,
        correlationId,
      )
    : null;
  if (!resolved) {
    const orgs = await listMyOrganizations(rt.tenancy, session.userId, correlationId);
    const first = orgs.find((o) => o.status !== 'pending_deletion') ?? orgs[0];
    if (first) {
      resolved = await resolveTenant(
        rt.tenancy,
        session.userId,
        first.organizationId.toString(),
        correlationId,
      );
      if (resolved)
        await setActiveOrganization(
          session.sessionId,
          session.userId,
          first.organizationId.toString(),
        );
    }
  }
  if (!resolved) return { kind: 'no-organization', session, ctx: base };
  const ctx: RequestContext = { ...base, tenant: resolved.tenant };
  // AUTH-012: after an owner two-factor recovery, every role must enrol again before use.
  const needsMfa =
    MFA_REQUIRED_ROLES.has(resolved.tenant.role) ||
    resolved.tenant.requireMfaForAll ||
    (!session.twoFactorEnabled && (await mfaReenrolmentRequired(rt.db, session.userId)));
  if (needsMfa && !session.twoFactorEnabled) return { kind: 'mfa-required', session, ctx };
  return { kind: 'ready', session, ctx, organizationStatus: resolved.organizationStatus };
}

/** Platform admin sessions are shorter (AUTH-009 proposed defaults): 30 min idle, 12 h absolute. */
export const ADMIN_IDLE_MS = 30 * 60 * 1000;
export const ADMIN_ABSOLUTE_MS = 12 * 60 * 60 * 1000;

export type AdminContextResult =
  | { kind: 'anonymous' }
  | { kind: 'not-admin' }
  | { kind: 'mfa-required' }
  | { kind: 'ready'; session: SessionInfo; ctx: RequestContext };

/**
 * Platform admin context (ADMIN-001): a signed-in user listed as an active platform admin, with
 * two-factor authentication. Admin sessions end after 30 minutes idle or 12 hours. Callers show
 * a 404 for `not-admin`, so the admin area is invisible to tenant users.
 */
export async function getAdminContext(): Promise<AdminContextResult> {
  const session = await getSessionInfo();
  if (!session) return { kind: 'anonymous' };
  const rt = await getRuntime();
  if (!(await isPlatformAdmin(rt.admin, session.userId))) return { kind: 'not-admin' };
  const now = Date.now();
  const lastSeen = (session.state?.lastSeenAt ?? session.createdAt).getTime();
  if (now - session.createdAt.getTime() > ADMIN_ABSOLUTE_MS || now - lastSeen > ADMIN_IDLE_MS) {
    await rt.db.collection('session').deleteOne({ token: session.token });
    await rt.db.collection('session_state').deleteOne({ sessionId: session.sessionId });
    rt.log.info({ reason: 'admin_session_timeout' }, 'admin session expired');
    return { kind: 'anonymous' };
  }
  if (!session.twoFactorEnabled) return { kind: 'mfa-required' };
  const h = await headers();
  const ctx: RequestContext = {
    actor: {
      kind: 'platform_admin',
      userId: session.userId,
      sessionId: session.sessionId,
      mfaVerified: true,
      ...(session.state?.reauthAt ? { reauthAt: session.state.reauthAt } : {}),
    },
    correlationId: randomUUID(),
    ...clientMeta(h, rt.ipHeaders),
  };
  return { kind: 'ready', session, ctx };
}

export async function setActiveOrganization(
  sessionId: string,
  userId: string,
  organizationId: string,
) {
  const rt = await getRuntime();
  await rt.db.collection<SessionStateDoc>('session_state').updateOne(
    { sessionId },
    {
      $set: { userId, activeOrganizationId: organizationId, lastSeenAt: new Date() },
      $unset: { reauthAt: '' },
    },
    { upsert: true },
  );
}

export async function markReauthenticated(sessionId: string) {
  const rt = await getRuntime();
  await rt.db
    .collection<SessionStateDoc>('session_state')
    .updateOne({ sessionId }, { $set: { reauthAt: new Date() } });
}

/** Accepts only same-site relative paths for post-login redirects (no open redirects). */
export { isSafeRelativePath, safeNext } from '@/lib/safe-path';

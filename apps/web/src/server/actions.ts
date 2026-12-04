'use server';

import { markMfaReenrolled, verifyReauthentication } from '@spectra/auth';
import {
  acceptInvitation,
  changeMemberRole,
  createOrganization,
  inviteMember,
  listMyOrganizations,
  queueAccountEmail,
  resolveTenant,
  revokeInvitation,
  runWithContext,
  setMemberStatus,
  type Role,
} from '@spectra/core';
import { AppError } from '@spectra/shared-types';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { getRuntime } from './runtime';
import {
  getRequestContext,
  getSessionInfo,
  markReauthenticated,
  setActiveOrganization,
} from './session';

export type ActionResult =
  | { ok: true; message?: string; data?: Record<string, string> }
  | { ok: false; code: string; message: string; fields?: string[] };

/** Maps errors to user-facing results; never leaks internals (SEC-001, API-005). */
async function run(fn: () => Promise<ActionResult | void>): Promise<ActionResult> {
  try {
    return (await fn()) ?? { ok: true };
  } catch (err) {
    if (err instanceof AppError) {
      const fields = (err.details?.fields as string[] | undefined) ?? undefined;
      return { ok: false, code: err.code, message: err.message, ...(fields ? { fields } : {}) };
    }
    if (err && typeof err === 'object' && 'digest' in err) throw err; // Next.js redirect/notFound
    const rt = await getRuntime();
    rt.log.error({ err }, 'server action failed');
    return { ok: false, code: 'INTERNAL', message: 'Something went wrong. Please try again.' };
  }
}

async function requireReady() {
  const r = await getRequestContext();
  if (r.kind !== 'ready') throw new AppError('UNAUTHENTICATED', 'Please sign in again');
  return r;
}

const str = (fd: FormData, key: string) => {
  const v = fd.get(key);
  return typeof v === 'string' ? v : '';
};

/** TEN-001 onboarding. */
export async function createOrganizationAction(
  _prev: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  const result = await run(async () => {
    const r = await getRequestContext();
    if (r.kind === 'anonymous') throw new AppError('UNAUTHENTICATED', 'Please sign in again');
    const rt = await getRuntime();
    const created = await runWithContext(r.ctx, () =>
      createOrganization(rt.tenancy, {
        name: str(fd, 'name'),
        timezone: str(fd, 'timezone') || 'Asia/Kolkata',
        contactEmail: str(fd, 'contactEmail') || r.session.email,
      }),
    );
    await setActiveOrganization(
      r.session.sessionId,
      r.session.userId,
      created.organizationId.toString(),
    );
  });
  if (result.ok) redirect('/app');
  return result;
}

/** TEN-002: switch the active organization (membership verified server-side). */
export async function switchOrganizationAction(fd: FormData): Promise<void> {
  const session = await getSessionInfo();
  if (!session) redirect('/login');
  const rt = await getRuntime();
  const orgId = str(fd, 'organizationId');
  const ok = await resolveTenant(rt.tenancy, session.userId, orgId, 'switch-org');
  if (ok) await setActiveOrganization(session.sessionId, session.userId, orgId);
  redirect('/app');
}

/** AUTH-010: password (+ TOTP when enabled) within the last 5 minutes. */
export async function reauthenticateAction(
  _prev: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  return run(async () => {
    const session = await getSessionInfo();
    if (!session) throw new AppError('UNAUTHENTICATED', 'Please sign in again');
    const rt = await getRuntime();
    const code = str(fd, 'code');
    const result = await verifyReauthentication({
      db: rt.db,
      authSecret: rt.authSecret,
      tokenKey: rt.tokenKey,
      userId: session.userId,
      password: str(fd, 'password'),
      ...(code ? { totpCode: code } : {}),
    });
    if (!result.ok) {
      rt.log.warn({ reason: result.locked ? 'locked' : 'mismatch' }, 're-authentication failed');
      if (result.locked)
        throw new AppError('RATE_LIMITED', 'Too many attempts. Please try again later.');
      throw new AppError('FORBIDDEN', 'The password or code is incorrect');
    }
    await markReauthenticated(session.sessionId);
    return { ok: true, message: 'Confirmed' };
  });
}

export async function inviteMemberAction(
  _prev: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  return run(async () => {
    const r = await requireReady();
    const rt = await getRuntime();
    const { token } = await runWithContext(r.ctx, () =>
      inviteMember(rt.tenancy, { email: str(fd, 'email'), role: str(fd, 'role') as Role }),
    );
    // Dev/test: the invitation link goes to the email sink (NOTIF-001).
    const url = `${rt.config.APP_BASE_URL}/invite/${token}`;
    await rt.mailer.send({
      to: str(fd, 'email').toLowerCase(),
      subject: `You're invited to join a team on ${rt.config.BRAND_NAME}`,
      url,
      kind: 'invitation',
      expiresAt: new Date(Date.now() + 7 * 24 * 3600_000), // TEN-003 invitation lifetime
    });
    revalidatePath('/app/settings/team');
    return { ok: true, message: 'Invitation sent' };
  });
}

export async function changeRoleAction(
  _prev: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  return run(async () => {
    const r = await requireReady();
    const rt = await getRuntime();
    await runWithContext(r.ctx, () =>
      changeMemberRole(rt.tenancy, {
        membershipId: str(fd, 'membershipId'),
        role: str(fd, 'role') as Role,
      }),
    );
    revalidatePath('/app/settings/team');
    return { ok: true, message: 'Role updated' };
  });
}

export async function setMemberStatusAction(
  _prev: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  return run(async () => {
    const r = await requireReady();
    const rt = await getRuntime();
    const status = str(fd, 'status') as 'active' | 'suspended' | 'removed';
    await runWithContext(r.ctx, () =>
      setMemberStatus(rt.tenancy, { membershipId: str(fd, 'membershipId'), status }),
    );
    revalidatePath('/app/settings/team');
    return {
      ok: true,
      message:
        status === 'active'
          ? 'Member reactivated'
          : status === 'suspended'
            ? 'Member suspended'
            : 'Member removed',
    };
  });
}

export async function revokeInvitationAction(
  _prev: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  return run(async () => {
    const r = await requireReady();
    const rt = await getRuntime();
    await runWithContext(r.ctx, () =>
      revokeInvitation(rt.tenancy, { invitationId: str(fd, 'invitationId') }),
    );
    revalidatePath('/app/settings/team');
    return { ok: true, message: 'Invitation revoked' };
  });
}

/** TEN-003: accept an invitation as the signed-in, verified user. */
export async function acceptInvitationAction(
  _prev: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  const result = await run(async () => {
    const session = await getSessionInfo();
    if (!session) throw new AppError('UNAUTHENTICATED', 'Please sign in again');
    const rt = await getRuntime();
    const accepted = await acceptInvitation(rt.tenancy, {
      token: str(fd, 'token'),
      userId: session.userId,
      email: session.email,
      emailVerified: session.emailVerified,
      correlationId: 'accept-invitation',
    });
    await setActiveOrganization(
      session.sessionId,
      session.userId,
      accepted.organizationId.toString(),
    );
  });
  if (result.ok) redirect('/app');
  return result;
}

/** For the org switcher. */
export async function myOrganizations() {
  const session = await getSessionInfo();
  if (!session) return [];
  const rt = await getRuntime();
  const orgs = await listMyOrganizations(rt.tenancy, session.userId, 'org-switcher');
  return orgs.map((o) => ({ id: o.organizationId.toString(), name: o.name, role: o.role }));
}

/**
 * 5b R6: once two-factor authentication is on, every other session of the user is revoked,
 * so no session that predates 2FA keeps working (mfaVerified is derived from the user flag).
 */
export async function completeMfaSetupAction(): Promise<ActionResult> {
  return run(async () => {
    const session = await getSessionInfo();
    if (!session) throw new AppError('UNAUTHENTICATED', 'Please sign in again');
    if (!session.twoFactorEnabled)
      throw new AppError('CONFLICT', 'Two-factor authentication is not enabled yet');
    const rt = await getRuntime();
    const { ObjectId } = await import('mongodb');
    await rt.db.collection('session').deleteMany({
      userId: new ObjectId(session.userId),
      token: { $exists: true },
      _id: { $ne: new ObjectId(session.sessionId) },
    });
    rt.log.info({ reason: 'mfa_enabled' }, 'other sessions revoked after enabling two-factor');
    // AUTH-012: a recovered account is unlocked once two-factor is set up again; NOTIF-001.
    await markMfaReenrolled(rt.db, session.userId);
    await queueAccountEmail(
      rt.notify.outbox,
      null,
      {
        userId: session.userId,
        kind: 'mfa_enabled',
        dedupKey: `mfa-enabled:${session.userId}:${Date.now()}`,
      }, // 6a-S06: one per event
      new Date(),
    );
    return { ok: true };
  });
}

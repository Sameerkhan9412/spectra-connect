import type { AppError } from '@spectra/shared-types';
import { Types } from 'mongoose';
import { describe, expect, it } from 'vitest';
import type { RequestContext } from '../context';
import { ACTIONS, decide } from './matrix';
import { assertCan } from './policy';
import { MFA_REQUIRED_ROLES, manageableRoles, ROLES, type Role } from './roles';

const ctx = (
  role: Role,
  extra: Partial<{ mfa: boolean; reauthAt: Date }> = {},
): RequestContext => ({
  actor: {
    kind: 'user',
    userId: 'u1',
    sessionId: 's1',
    emailVerified: true,
    mfaVerified: extra.mfa ?? true,
    ...(extra.reauthAt ? { reauthAt: extra.reauthAt } : {}),
  },
  tenant: { organizationId: new Types.ObjectId(), role, membershipId: new Types.ObjectId() },
  correlationId: 'c1',
});

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (e) {
    return (e as AppError).code;
  }
};

describe('permission matrix (TEST-001 baseline)', () => {
  it('covers every action for every role with a valid decision', () => {
    for (const action of ACTIONS)
      for (const role of ROLES)
        expect(['allow', 'deny', 'constraint']).toContain(decide(role, action).kind);
  });

  it('matches key PERMISSION_MATRIX rows exactly', () => {
    const row = (action: (typeof ACTIONS)[number]) => ROLES.map((r) => decide(r, action).kind);
    expect(row('wallet.recharge')).toEqual(['allow', 'deny', 'deny', 'deny', 'deny', 'allow']);
    expect(row('contacts.erase')).toEqual(['allow', 'allow', 'deny', 'deny', 'deny', 'deny']);
    expect(row('inbox.reply')).toEqual(['allow', 'allow', 'deny', 'allow', 'deny', 'deny']);
    expect(row('members.manage')).toEqual(['allow', 'constraint', 'deny', 'deny', 'deny', 'deny']);
    expect(row('audit.view')).toEqual(['allow', 'allow', 'deny', 'deny', 'deny', 'deny']);
  });

  it('enforces every cell through assertCan for every role (generated)', () => {
    for (const action of ACTIONS) {
      for (const role of ROLES) {
        const d = decide(role, action);
        const code = codeOf(() => assertCan(ctx(role), action));
        if (d.kind === 'allow') expect(code, `${role} ${action}`).toBeUndefined();
        else expect(code, `${role} ${action}`).toBe('FORBIDDEN');
        if (d.kind === 'constraint') {
          expect(
            codeOf(() => assertCan(ctx(role), action, { constraints: { [d.name]: () => true } })),
          ).toBeUndefined();
          expect(
            codeOf(() => assertCan(ctx(role), action, { constraints: { [d.name]: () => false } })),
          ).toBe('FORBIDDEN');
        }
      }
    }
  });
});

describe('assertCan gates', () => {
  it('401 without a user session', () => {
    expect(codeOf(() => assertCan(undefined, 'org.view'))).toBe('UNAUTHENTICATED');
  });

  it('requires verified MFA for privileged roles only (AUTH-004)', () => {
    for (const role of ROLES) {
      const code = codeOf(() => assertCan(ctx(role, { mfa: false }), 'org.view'));
      expect(code).toBe(MFA_REQUIRED_ROLES.has(role) ? 'MFA_REQUIRED' : undefined);
    }
  });

  it('requires re-authentication within 5 minutes when asked (AUTH-010)', () => {
    const now = new Date('2026-12-03T10:00:00Z');
    expect(
      codeOf(() => assertCan(ctx('organization_owner'), 'org.delete', { reauth: true, now })),
    ).toBe('REAUTH_REQUIRED');
    const fresh = ctx('organization_owner', { reauthAt: new Date(now.getTime() - 4 * 60_000) });
    expect(codeOf(() => assertCan(fresh, 'org.delete', { reauth: true, now }))).toBeUndefined();
    const stale = ctx('organization_owner', { reauthAt: new Date(now.getTime() - 6 * 60_000) });
    expect(codeOf(() => assertCan(stale, 'org.delete', { reauth: true, now }))).toBe(
      'REAUTH_REQUIRED',
    );
  });
});

describe('grantable roles (TEN-004)', () => {
  it('owners manage all roles; admins only marketer and support; others none', () => {
    expect([...manageableRoles('organization_owner')].sort()).toEqual([...ROLES].sort());
    expect([...manageableRoles('organization_admin')].sort()).toEqual([
      'marketer',
      'support_agent',
    ]);
    for (const r of ['marketer', 'support_agent', 'developer', 'billing_manager'] as const)
      expect(manageableRoles(r).size).toBe(0);
  });
});

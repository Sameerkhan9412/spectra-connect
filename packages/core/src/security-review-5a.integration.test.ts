/**
 * Regression tests for the independent 5a security review (findings F1–F7, F12–F14).
 * Synthetic data only.
 */
import { createDbConnection } from '@spectra/database';
import { startTestReplSet } from '@spectra/database/testing';
import type { AppError } from '@spectra/shared-types';
import { Types, type Connection } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assertCan } from './authz/policy';
import type { Role } from './authz/roles';
import { runWithContext, type RequestContext } from './context';
import { registerCoreModels, type CoreModels } from './models';
import { onCrossTenantAccess, TenantScopeError } from './tenant-guard';
import {
  acceptInvitation,
  changeMemberRole,
  createOrganization,
  inviteMember,
  resolveTenant,
  setMemberStatus,
  type TenancyDeps,
} from './tenancy/service';

let stop: () => Promise<void>;
let conn: Connection;
let models: CoreModels;
let deps: TenancyDeps;
const observer = () => undefined;

beforeAll(async () => {
  const rs = await startTestReplSet();
  stop = rs.stop;
  conn = await createDbConnection(rs.uri, { autoIndex: true });
  models = registerCoreModels(conn);
  await conn.syncIndexes();
  deps = {
    conn,
    models,
    now: () => new Date(),
    tokenKey: 'review-token-key-'.padEnd(40, 'k'),
    onAccessReduced: () => Promise.resolve(),
  };
  onCrossTenantAccess(observer);
});

afterAll(async () => {
  await conn?.close();
  await stop?.();
});

beforeEach(async () => {
  onCrossTenantAccess(observer);
  for (const c of Object.values(conn.collections)) await c.deleteMany({});
});

const ctxFor = (
  userId: string,
  tenant?: RequestContext['tenant'],
  extra: Partial<{ emailVerified: boolean; mfa: boolean }> = {},
): RequestContext => ({
  actor: {
    kind: 'user',
    userId,
    sessionId: `s-${userId}`,
    emailVerified: extra.emailVerified ?? true,
    mfaVerified: extra.mfa ?? true,
    reauthAt: new Date(),
  },
  ...(tenant ? { tenant } : {}),
  correlationId: 't',
});

async function asUser<T>(
  userId: string,
  orgId: Types.ObjectId | null,
  fn: () => Promise<T>,
): Promise<T> {
  if (!orgId) return runWithContext(ctxFor(userId), fn);
  const r = await resolveTenant(deps, userId, orgId.toString(), 't');
  if (!r) throw new Error(`no membership for ${userId}`);
  return runWithContext(ctxFor(userId, r.tenant), fn);
}

const newOrg = (owner: string, name = 'Acme') =>
  asUser(owner, null, () =>
    createOrganization(deps, { name, contactEmail: `${owner}@example.test` }),
  );

async function addMember(orgId: Types.ObjectId, inviter: string, userId: string, role: Role) {
  const { token } = await asUser(inviter, orgId, () =>
    inviteMember(deps, { email: `${userId}@example.test`, role }),
  );
  return acceptInvitation(deps, {
    token,
    userId,
    email: `${userId}@example.test`,
    emailVerified: true,
    correlationId: 't',
  });
}

const code = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: AppError) => e.code ?? e.name,
  );

describe('F1/F2: updates can never move documents between tenants', () => {
  it('rejects organizationId changes through any update operator, rename, replace, pipeline or bulkWrite', async () => {
    const a = await newOrg('ownerA');
    const b = await newOrg('ownerB', 'Beta');
    await asUser('ownerA', a.organizationId, async () => {
      const f = { organizationId: a.organizationId, userId: 'ownerA' };
      const attempts: Promise<unknown>[] = [
        models.Membership.updateOne(f, { $max: { organizationId: b.organizationId } }).exec(),
        models.Membership.updateOne(f, { $min: { organizationId: b.organizationId } }).exec(),
        models.Membership.updateOne(
          f,
          { $setOnInsert: { organizationId: b.organizationId } },
          { upsert: true },
        ).exec(),
        models.Membership.updateOne(f, { $unset: { organizationId: 1 } }).exec(),
        models.Membership.updateOne(f, { $rename: { grantedBy: 'organizationId' } }).exec(),
        models.Membership.updateOne(f, [{ $set: { organizationId: b.organizationId } }], {
          updatePipeline: true,
        }).exec(),
        models.Membership.replaceOne(f, {
          organizationId: b.organizationId,
          userId: 'ownerA',
          role: 'marketer',
          status: 'active',
          grantedBy: 'x',
        }).exec(),
        models.Membership.bulkWrite([
          { updateOne: { filter: f, update: { $set: { organizationId: b.organizationId } } } },
        ]),
        models.Membership.bulkWrite([
          {
            replaceOne: {
              filter: f,
              replacement: {
                organizationId: b.organizationId,
                userId: 'ownerA',
                role: 'marketer',
                status: 'active',
                grantedBy: 'x',
              } as never,
            },
          },
        ]),
      ];
      for (const attempt of attempts)
        await expect(attempt).rejects.toBeInstanceOf(TenantScopeError);
    });
    const stillA = await asUser('ownerA', a.organizationId, () =>
      models.Membership.countDocuments({ organizationId: a.organizationId }).exec(),
    );
    expect(stillA).toBe(1);
  });
});

describe('F3: $lookup sub-pipelines are walked fully', () => {
  it('rejects nested $unionWith and lookups into non-tenant collections', async () => {
    const a = await newOrg('ownerA');
    await asUser('ownerA', a.organizationId, async () => {
      await expect(
        models.Membership.aggregate([
          { $match: { organizationId: a.organizationId } },
          {
            $lookup: {
              from: 'invitations',
              pipeline: [
                { $match: { organizationId: a.organizationId } },
                { $unionWith: 'account' },
              ],
              as: 'x',
            },
          },
        ]).exec(),
      ).rejects.toThrow(/\$unionWith/);
      await expect(
        models.Membership.aggregate([
          { $match: { organizationId: a.organizationId } },
          { $lookup: { from: 'session', pipeline: [], as: 'x' } },
        ]).exec(),
      ).rejects.toThrow(/not allowed/);
    });
  });
});

describe('F5: cross-tenant escape hatch', () => {
  it('is refused when no audit observer is registered', async () => {
    await newOrg('ownerA');
    onCrossTenantAccess(undefined);
    await expect(
      runWithContext({ actor: { kind: 'system', job: 'retention' }, correlationId: 't' }, () =>
        models.Membership.find({}).setOptions({ crossTenant: 'scan' }).lean(),
      ),
    ).rejects.toBeInstanceOf(TenantScopeError);
  });

  it('requires MFA for platform admins', async () => {
    await newOrg('ownerA');
    const admin = (mfaVerified: boolean): RequestContext => ({
      actor: { kind: 'platform_admin', userId: 'pa', sessionId: 'p', mfaVerified },
      correlationId: 't',
    });
    await expect(
      runWithContext(admin(false), () =>
        models.Membership.find({}).setOptions({ crossTenant: 'ops' }).lean(),
      ),
    ).rejects.toBeInstanceOf(TenantScopeError);
    expect(
      await runWithContext(admin(true), () =>
        models.Membership.find({}).setOptions({ crossTenant: 'ops' }).lean(),
      ),
    ).toHaveLength(1);
  });
});

describe('F6: audit log is insert-only through every model path', () => {
  it('blocks bulkWrite deletes/updates and findOneAndReplace', async () => {
    const a = await newOrg('ownerA');
    await asUser('ownerA', a.organizationId, async () => {
      await expect(
        models.AuditLog.bulkWrite([
          { deleteMany: { filter: { organizationId: a.organizationId } } },
        ]),
      ).rejects.toThrow(/insert-only/);
      await expect(
        models.AuditLog.findOneAndReplace(
          { organizationId: a.organizationId },
          { organizationId: a.organizationId },
        ).exec(),
      ).rejects.toThrow();
      expect(
        await models.AuditLog.countDocuments({ organizationId: a.organizationId }).exec(),
      ).toBeGreaterThan(0);
    });
  });
});

describe('F7: last-owner protection under concurrency', () => {
  it('two owners demoting each other at the same time leaves at least one owner', async () => {
    const { organizationId, membershipId } = await newOrg('o1');
    const second = await addMember(organizationId, 'o1', 'o2', 'organization_owner');
    const results = await Promise.allSettled([
      asUser('o1', organizationId, () =>
        changeMemberRole(deps, { membershipId: second.membershipId.toString(), role: 'marketer' }),
      ),
      asUser('o2', organizationId, () =>
        changeMemberRole(deps, { membershipId: membershipId.toString(), role: 'marketer' }),
      ),
    ]);
    const owners = await runWithContext(
      { actor: { kind: 'system', job: 'retention' }, correlationId: 't' },
      () =>
        models.Membership.countDocuments({
          organizationId,
          role: 'organization_owner',
          status: 'active',
        }).setOptions({ crossTenant: 'test count' }),
    );
    expect(owners).toBeGreaterThanOrEqual(1);
    expect(results.filter((r) => r.status === 'fulfilled').length).toBeLessThanOrEqual(1);
  });

  it('concurrent suspension of both owners also keeps one owner', async () => {
    const { organizationId, membershipId } = await newOrg('o1');
    const second = await addMember(organizationId, 'o1', 'o2', 'organization_owner');
    await Promise.allSettled([
      asUser('o1', organizationId, () =>
        setMemberStatus(deps, {
          membershipId: second.membershipId.toString(),
          status: 'suspended',
        }),
      ),
      asUser('o2', organizationId, () =>
        setMemberStatus(deps, { membershipId: membershipId.toString(), status: 'suspended' }),
      ),
    ]);
    const owners = await runWithContext(
      { actor: { kind: 'system', job: 'retention' }, correlationId: 't' },
      () =>
        models.Membership.countDocuments({
          organizationId,
          role: 'organization_owner',
          status: 'active',
        }).setOptions({ crossTenant: 'test count' }),
    );
    expect(owners).toBeGreaterThanOrEqual(1);
  });
});

describe('F12/F13: email verification and org MFA policy', () => {
  it('unverified users cannot create an organization (AUTH-001)', async () => {
    const r = await code(
      runWithContext(ctxFor('u1', undefined, { emailVerified: false }), () =>
        createOrganization(deps, { name: 'Nope', contactEmail: 'u1@example.test' }),
      ),
    );
    expect(r).toBe('FORBIDDEN');
  });

  it('org policy "require MFA for all" applies to non-privileged roles (AUTH-004)', () => {
    const tenant = {
      organizationId: new Types.ObjectId(),
      role: 'marketer' as const,
      membershipId: new Types.ObjectId(),
    };
    expect(() =>
      assertCan(
        ctxFor('m', { ...tenant, requireMfaForAll: false }, { mfa: false }),
        'templates.view',
      ),
    ).not.toThrow();
    expect(() =>
      assertCan(
        ctxFor('m', { ...tenant, requireMfaForAll: true }, { mfa: false }),
        'templates.view',
      ),
    ).toThrow(/Two-factor/);
  });
});

describe('F14: invitations are re-validated at acceptance', () => {
  it('an admin invitation is void once the inviting owner is demoted', async () => {
    const { organizationId, membershipId } = await newOrg('o1');
    await addMember(organizationId, 'o1', 'o2', 'organization_owner');
    const { token } = await asUser('o1', organizationId, () =>
      inviteMember(deps, { email: 'adm@example.test', role: 'organization_admin' }),
    );
    await asUser('o2', organizationId, () =>
      changeMemberRole(deps, { membershipId: membershipId.toString(), role: 'marketer' }),
    );
    const r = await code(
      acceptInvitation(deps, {
        token,
        userId: 'adm',
        email: 'adm@example.test',
        emailVerified: true,
        correlationId: 't',
      }),
    );
    expect(r).toBe('NOT_FOUND');
  });
});

import { createDbConnection } from '@spectra/database';
import { startTestReplSet } from '@spectra/database/testing';
import type { AppError } from '@spectra/shared-types';
import { Types, type Connection } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Role } from './authz/roles';
import { runWithContext, type RequestContext } from './context';
import { registerCoreModels, type CoreModels } from './models';
import { onCrossTenantAccess, TenantScopeError } from './tenant-guard';
import {
  acceptInvitation,
  changeMemberRole,
  createOrganization,
  inviteMember,
  listMyOrganizations,
  resolveTenant,
  setMemberStatus,
  type TenancyDeps,
} from './tenancy/service';

let stop: () => Promise<void>;
let conn: Connection;
let models: CoreModels;
let deps: TenancyDeps;
let clock = new Date('2026-12-03T10:00:00Z');
const revoked: string[] = [];
const crossTenantLog: string[] = [];
const defaultObserver = (i: { actor: string }) => void crossTenantLog.push(i.actor);

beforeAll(async () => {
  const rs = await startTestReplSet();
  stop = rs.stop;
  conn = await createDbConnection(rs.uri, { autoIndex: true });
  models = registerCoreModels(conn);
  await conn.syncIndexes();
  deps = {
    conn,
    models,
    now: () => clock,
    tokenKey: 'test-token-key-'.padEnd(40, 'k'),
    onAccessReduced: (u) => Promise.resolve(void revoked.push(u)),
  };
  onCrossTenantAccess(defaultObserver);
});

afterAll(async () => {
  await conn?.close();
  await stop?.();
});

beforeEach(async () => {
  clock = new Date('2026-12-03T10:00:00Z');
  revoked.length = 0;
  for (const m of Object.values(conn.collections)) await m.deleteMany({});
});

const userCtx = (
  userId: string,
  tenant?: RequestContext['tenant'],
  reauth = true,
): RequestContext => ({
  actor: {
    kind: 'user',
    userId,
    sessionId: `s-${userId}`,
    emailVerified: true,
    mfaVerified: true,
    ...(reauth ? { reauthAt: clock } : {}),
  },
  ...(tenant ? { tenant } : {}),
  correlationId: 'test',
});

async function asUser<T>(
  userId: string,
  orgId: Types.ObjectId | null,
  fn: () => Promise<T>,
  reauth = true,
): Promise<T> {
  if (!orgId) return runWithContext(userCtx(userId), fn);
  const resolved = await resolveTenant(deps, userId, orgId.toString(), 'test');
  if (!resolved) throw new Error(`no membership for ${userId}`);
  return runWithContext(userCtx(userId, resolved.tenant, reauth), fn);
}

async function newOrg(owner: string, name = 'Acme Retail') {
  return asUser(owner, null, () =>
    createOrganization(deps, { name, contactEmail: `${owner}@example.test` }),
  );
}

async function addMember(orgId: Types.ObjectId, inviter: string, userId: string, role: Role) {
  const { token } = await asUser(inviter, orgId, () =>
    inviteMember(deps, { email: `${userId}@example.test`, role }),
  );
  return acceptInvitation(deps, {
    token,
    userId,
    email: `${userId}@example.test`,
    emailVerified: true,
    correlationId: 'test',
  });
}

const errorCode = async (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: AppError) => e.code ?? e.name,
  );

describe('tenant guard (TEN-007, LLD §3)', () => {
  it('rejects tenant queries without a tenant context or organizationId', async () => {
    await expect(models.Membership.find({}).lean()).rejects.toBeInstanceOf(TenantScopeError);
    const { organizationId } = await newOrg('owner1');
    await asUser('owner1', organizationId, async () => {
      await expect(models.Membership.find({ userId: 'owner1' }).lean()).rejects.toThrow(
        /lacks organizationId/,
      );
    });
  });

  it('rejects another tenant id, operator filters, unscoped aggregates and unsafe stages', async () => {
    const a = await newOrg('ownerA');
    const b = await newOrg('ownerB', 'Beta');
    await asUser('ownerA', a.organizationId, async () => {
      await expect(
        models.Membership.find({ organizationId: b.organizationId }).lean(),
      ).rejects.toThrow(/does not match/);
      await expect(
        models.Membership.find({
          organizationId: { $ne: a.organizationId } as unknown as Types.ObjectId,
        }).lean(),
      ).rejects.toThrow(TenantScopeError);
      await expect(models.Membership.aggregate([{ $group: { _id: '$role' } }])).rejects.toThrow(
        /start with a tenant \$match/,
      );
      await expect(
        models.Membership.aggregate([
          { $match: { organizationId: a.organizationId } },
          { $out: 'leak' },
        ]),
      ).rejects.toThrow(/\$merge\/\$out/);
      await expect(
        models.Membership.aggregate([
          { $match: { organizationId: a.organizationId } },
          {
            $lookup: {
              from: 'invitations',
              localField: 'organizationId',
              foreignField: 'organizationId',
              as: 'x',
            },
          },
        ]),
      ).rejects.toThrow(/must start with a tenant \$match/);
      await expect(models.Membership.estimatedDocumentCount()).rejects.toThrow(/unscoped/);
      // Own-tenant access works.
      expect(await models.Membership.countDocuments({ organizationId: a.organizationId })).toBe(1);
    });
  });

  it('rejects writes for another tenant and moving documents between tenants', async () => {
    const a = await newOrg('ownerA');
    const b = await newOrg('ownerB', 'Beta');
    await asUser('ownerA', a.organizationId, async () => {
      await expect(
        models.Membership.create({
          organizationId: b.organizationId,
          userId: 'x',
          role: 'marketer',
          status: 'active',
          grantedBy: 'ownerA',
        }),
      ).rejects.toThrow(TenantScopeError);
      await expect(
        models.Membership.insertMany([
          {
            organizationId: b.organizationId,
            userId: 'y',
            role: 'marketer',
            status: 'active',
            grantedBy: 'ownerA',
          },
        ]),
      ).rejects.toThrow(TenantScopeError);
      await expect(
        models.Membership.updateOne(
          { organizationId: a.organizationId, userId: 'ownerA' },
          { $set: { organizationId: b.organizationId } },
        ),
      ).rejects.toThrow(/cannot be updated/);
      await expect(
        models.Membership.bulkWrite([
          { deleteMany: { filter: { organizationId: b.organizationId } } },
        ]),
      ).rejects.toThrow(TenantScopeError);
    });
  });

  it('allows cross-tenant access only for allow-listed system jobs, and reports it', async () => {
    await newOrg('ownerA');
    const seen: string[] = [];
    onCrossTenantAccess((i) => seen.push(i.actor));
    try {
      await expect(
        asUser('ownerA', null, () =>
          models.Membership.find({}).setOptions({ crossTenant: 'nope' }).lean(),
        ),
      ).rejects.toThrow(TenantScopeError);
      await expect(
        runWithContext({ actor: { kind: 'system', job: 'not-allowed' }, correlationId: 't' }, () =>
          models.Membership.find({}).setOptions({ crossTenant: 'x' }).lean(),
        ),
      ).rejects.toThrow(TenantScopeError);
      const rows = await runWithContext(
        { actor: { kind: 'system', job: 'retention' }, correlationId: 't' },
        () => models.Membership.find({}).setOptions({ crossTenant: 'retention scan' }).lean(),
      );
      expect(rows).toHaveLength(1);
      expect(seen).toEqual(['system:retention']);
    } finally {
      onCrossTenantAccess(defaultObserver);
    }
  });

  it('keeps the audit log insert-only (AUDIT-003)', async () => {
    const a = await newOrg('ownerA');
    await asUser('ownerA', a.organizationId, async () => {
      await expect(
        models.AuditLog.deleteMany({ organizationId: a.organizationId }),
      ).rejects.toThrow(/insert-only/);
      await expect(
        models.AuditLog.updateOne({ organizationId: a.organizationId }, { $set: { action: 'x' } }),
      ).rejects.toThrow(/insert-only/);
    });
  });
});

describe('tenancy (TEN-001…005, SM-008)', () => {
  it('creates an organization with an active owner membership and an audit entry', async () => {
    const { organizationId } = await newOrg('owner1');
    const resolved = await resolveTenant(deps, 'owner1', organizationId.toString(), 't');
    expect(resolved?.tenant.role).toBe('organization_owner');
    expect(resolved?.organizationStatus).toBe('active');
    const audits = await asUser('owner1', organizationId, () =>
      models.AuditLog.find({ organizationId }).lean(),
    );
    expect(audits.map((x) => x.action)).toEqual(['org.created']);
  });

  it('never resolves a tenant without an active membership (TEN-002)', async () => {
    const { organizationId } = await newOrg('owner1');
    expect(await resolveTenant(deps, 'stranger', organizationId.toString(), 't')).toBeNull();
    expect(await resolveTenant(deps, 'owner1', 'not-an-id', 't')).toBeNull();
    expect(await resolveTenant(deps, 'owner1', new Types.ObjectId().toString(), 't')).toBeNull();
  });

  it("lists only the user's own organizations", async () => {
    await newOrg('owner1', 'One');
    await newOrg('owner2', 'Two');
    const mine = await listMyOrganizations(deps, 'owner1', 't');
    expect(mine.map((o) => o.name)).toEqual(['One']);
  });

  it('invitations are single-use, email-bound and expire after 7 days (TEN-003)', async () => {
    const { organizationId } = await newOrg('owner1');
    const { token } = await asUser('owner1', organizationId, () =>
      inviteMember(deps, { email: 'Mkt@Example.test', role: 'marketer' }),
    );
    expect(
      await errorCode(
        acceptInvitation(deps, {
          token,
          userId: 'mkt',
          email: 'other@example.test',
          emailVerified: true,
          correlationId: 't',
        }),
      ),
    ).toBe('FORBIDDEN');
    expect(
      await errorCode(
        acceptInvitation(deps, {
          token,
          userId: 'mkt',
          email: 'mkt@example.test',
          emailVerified: false,
          correlationId: 't',
        }),
      ),
    ).toBe('FORBIDDEN');
    const ok = await acceptInvitation(deps, {
      token,
      userId: 'mkt',
      email: 'mkt@example.test',
      emailVerified: true,
      correlationId: 't',
    });
    expect(ok.role).toBe('marketer');
    expect(
      await errorCode(
        acceptInvitation(deps, {
          token,
          userId: 'mkt2',
          email: 'mkt@example.test',
          emailVerified: true,
          correlationId: 't',
        }),
      ),
    ).toBe('NOT_FOUND');

    const second = await asUser('owner1', organizationId, () =>
      inviteMember(deps, { email: 'late@example.test', role: 'support_agent' }),
    );
    clock = new Date(clock.getTime() + 7 * 24 * 60 * 60 * 1000 + 1);
    expect(
      await errorCode(
        acceptInvitation(deps, {
          token: second.token,
          userId: 'late',
          email: 'late@example.test',
          emailVerified: true,
          correlationId: 't',
        }),
      ),
    ).toBe('CONFLICT');
    expect(
      await errorCode(
        acceptInvitation(deps, {
          token: 'forged-token',
          userId: 'x',
          email: 'x@example.test',
          emailVerified: true,
          correlationId: 't',
        }),
      ),
    ).toBe('NOT_FOUND');
  });

  it('admins grant only marketer and support_agent; vertical escalation is rejected (FS-30)', async () => {
    const { organizationId } = await newOrg('owner1');
    await addMember(organizationId, 'owner1', 'admin1', 'organization_admin');
    for (const role of [
      'organization_owner',
      'organization_admin',
      'billing_manager',
      'developer',
    ] as const) {
      expect(
        await errorCode(
          asUser('admin1', organizationId, () =>
            inviteMember(deps, { email: `x-${role}@example.test`, role }),
          ),
        ),
      ).toBe('FORBIDDEN');
    }
    await addMember(organizationId, 'admin1', 'mkt1', 'marketer');
    const mkt = await resolveTenant(deps, 'mkt1', organizationId.toString(), 't');
    expect(
      await errorCode(
        asUser('admin1', organizationId, () =>
          changeMemberRole(deps, {
            membershipId: mkt!.tenant.membershipId.toString(),
            role: 'organization_admin',
          }),
        ),
      ),
    ).toBe('FORBIDDEN');
    expect(
      (
        await asUser('admin1', organizationId, () =>
          changeMemberRole(deps, {
            membershipId: mkt!.tenant.membershipId.toString(),
            role: 'support_agent',
          }),
        )
      ).changed,
    ).toBe(true);
    expect(revoked).toContain('mkt1');
  });

  it('privileged grants need re-authentication (AUTH-010)', async () => {
    const { organizationId } = await newOrg('owner1');
    expect(
      await errorCode(
        asUser(
          'owner1',
          organizationId,
          () => inviteMember(deps, { email: 'b@example.test', role: 'billing_manager' }),
          false,
        ),
      ),
    ).toBe('REAUTH_REQUIRED');
    expect(
      await errorCode(
        asUser(
          'owner1',
          organizationId,
          () => inviteMember(deps, { email: 'm@example.test', role: 'marketer' }),
          false,
        ),
      ),
    ).toBeUndefined();
  });

  it('nobody changes their own role and the last owner is protected (FS-29)', async () => {
    const { organizationId, membershipId } = await newOrg('owner1');
    expect(
      await errorCode(
        asUser('owner1', organizationId, () =>
          changeMemberRole(deps, { membershipId: membershipId.toString(), role: 'marketer' }),
        ),
      ),
    ).toBe('FORBIDDEN');
    await addMember(organizationId, 'owner1', 'owner2', 'organization_owner');
    // owner2 demotes owner1 (allowed: two owners exist)…
    expect(
      (
        await asUser('owner2', organizationId, () =>
          changeMemberRole(deps, {
            membershipId: membershipId.toString(),
            role: 'organization_admin',
          }),
        )
      ).changed,
    ).toBe(true);
    // …but owner1 (now admin) cannot touch the last owner.
    const owner2 = await resolveTenant(deps, 'owner2', organizationId.toString(), 't');
    expect(
      await errorCode(
        asUser('owner1', organizationId, () =>
          setMemberStatus(deps, {
            membershipId: owner2!.tenant.membershipId.toString(),
            status: 'removed',
          }),
        ),
      ),
    ).toBe('FORBIDDEN');
  });

  it('suspension and removal follow SM-008 and revoke access', async () => {
    const { organizationId } = await newOrg('owner1');
    await addMember(organizationId, 'owner1', 'sup1', 'support_agent');
    const sup = (await resolveTenant(
      deps,
      'sup1',
      organizationId.toString(),
      't',
    ))!.tenant.membershipId.toString();
    await asUser('owner1', organizationId, () =>
      setMemberStatus(deps, { membershipId: sup, status: 'suspended' }),
    );
    expect(await resolveTenant(deps, 'sup1', organizationId.toString(), 't')).toBeNull();
    expect(revoked).toContain('sup1');
    await asUser('owner1', organizationId, () =>
      setMemberStatus(deps, { membershipId: sup, status: 'active' }),
    );
    await asUser('owner1', organizationId, () =>
      setMemberStatus(deps, { membershipId: sup, status: 'removed' }),
    );
    expect(
      await errorCode(
        asUser('owner1', organizationId, () =>
          setMemberStatus(deps, { membershipId: sup, status: 'active' }),
        ),
      ),
    ).toBe('NOT_FOUND');
  });

  it("a member of one org gets 404 for another org's member IDs (SEC-001)", async () => {
    const a = await newOrg('ownerA');
    const b = await newOrg('ownerB', 'Beta');
    expect(
      await errorCode(
        asUser('ownerA', a.organizationId, () =>
          changeMemberRole(deps, { membershipId: b.membershipId.toString(), role: 'marketer' }),
        ),
      ),
    ).toBe('NOT_FOUND');
  });
});

import { createHmac, randomBytes } from 'node:crypto';
import { isDuplicateKeyError, trusted, withTxn } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import { Types, type ClientSession, type Connection } from 'mongoose';
import { z } from 'zod';
import { recordAudit } from '../audit';
import { assertCan } from '../authz/policy';
import { manageableRoles, REAUTH_TO_GRANT, ROLES, type Role } from '../authz/roles';
import {
  currentContext,
  runWithContext,
  type RequestContext,
  type TenantContext,
} from '../context';
import type { CoreModels, MembershipDoc, OrgStatus } from '../models';
import { membershipSM } from './state-machines';

export interface TenancyDeps {
  conn: Connection;
  models: CoreModels;
  now: () => Date;
  /** Dedicated secret for keyed token hashes (LLD §13); ≥ 32 characters, from the secret store. */
  tokenKey: string;
  /**
   * Called after a member loses access or privileges, to revoke their sessions (AUTH-007).
   * Required; `resolveTenant` also re-reads membership on every request as a second line.
   */
  onAccessReduced: (userId: string, organizationId: Types.ObjectId) => Promise<void>;
}

const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // TEN-003 default 7 days
const INVITATIONS_PER_HOUR = 20; // SEC-004 default

const createOrgInput = z.strictObject({
  name: z.string().trim().min(2).max(120),
  country: z.string().length(2).default('IN'),
  timezone: z.string().min(1).max(64).default('Asia/Kolkata'),
  defaultCountryCode: z
    .string()
    .regex(/^\d{1,4}$/)
    .default('91'),
  contactEmail: z.email(),
});

const inviteInput = z.strictObject({
  email: z.email().transform((e) => e.toLowerCase()),
  role: z.enum(ROLES),
});

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw new AppError('VALIDATION_FAILED', 'Invalid input', {
      fields: r.error.issues.map((i) => i.path.join('.')),
    });
  }
  return r.data;
}

const hashToken = (key: string, token: string) =>
  createHmac('sha256', key).update(token).digest('hex');

const slugify = (name: string) =>
  `${
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'org'
  }-${randomBytes(3).toString('hex')}`;

/**
 * Serialises membership-role changes per organization: every such transaction bumps the
 * organization's version, so concurrent "demote each other" transactions conflict and
 * the retried one sees the updated owner count (fixes write skew, 5a F7).
 */
async function lockOrganization(deps: TenancyDeps, orgId: Types.ObjectId, session: ClientSession) {
  await deps.models.Organization.updateOne({ _id: orgId }, { $inc: { version: 1 } }, { session });
}

/** TEN-001 (+T1 partial): organization + owner membership + audit, one transaction. */
export async function createOrganization(deps: TenancyDeps, input: unknown) {
  const ctx = currentContext();
  if (!ctx || ctx.actor.kind !== 'user') throw new AppError('UNAUTHENTICATED', 'Sign in required');
  const actor = ctx.actor;
  if (!actor.emailVerified) throw new AppError('FORBIDDEN', 'Verify your email address first'); // AUTH-001
  const data = parse(createOrgInput, input);
  const now = deps.now();
  return withTxn(deps.conn, async (session) => {
    const [org] = await deps.models.Organization.create(
      [{ ...data, slug: slugify(data.name), createdBy: actor.userId, status: 'active' }],
      { session },
    );
    const membershipId = new Types.ObjectId();
    const tenant: TenantContext = {
      organizationId: org!._id,
      role: 'organization_owner',
      membershipId,
      requireMfaForAll: false,
    };
    return runWithContext({ ...ctx, tenant }, async () => {
      await deps.models.Membership.create(
        [
          {
            _id: membershipId,
            organizationId: org!._id,
            userId: actor.userId,
            role: 'organization_owner',
            status: 'active',
            grantedBy: actor.userId,
          },
        ],
        { session },
      );
      await recordAudit(
        deps.models,
        currentContext()!,
        { action: 'org.created', target: { kind: 'organization', id: org!._id.toString() } },
        session,
        now,
      );
      return { organizationId: org!._id, membershipId };
    });
  });
}

export interface ResolvedTenant {
  tenant: TenantContext;
  organizationStatus: OrgStatus;
}

/**
 * TEN-002: resolve the active organization from server-side state only. Returns null
 * when the user has no active membership there (callers answer 404).
 */
export async function resolveTenant(
  deps: TenancyDeps,
  userId: string,
  organizationId: string,
  correlationId: string,
): Promise<ResolvedTenant | null> {
  if (!Types.ObjectId.isValid(organizationId)) return null;
  const orgId = new Types.ObjectId(organizationId);
  return runWithContext(
    { actor: { kind: 'system', job: 'tenant-resolution' }, correlationId },
    async () => {
      const membership = await deps.models.Membership.findOne({
        organizationId: orgId,
        userId,
        status: 'active',
      })
        .setOptions({ crossTenant: 'resolve active membership' })
        .lean();
      if (!membership) return null;
      const org = await deps.models.Organization.findById(orgId).lean();
      if (!org || org.status === 'deleted') return null;
      return {
        tenant: {
          organizationId: orgId,
          role: membership.role,
          membershipId: membership._id,
          requireMfaForAll: org.settings.requireMfaForAll,
          organizationStatus: org.status,
        },
        organizationStatus: org.status,
      };
    },
  );
}

/** Organizations the user can switch to (org switcher). */
export async function listMyOrganizations(
  deps: TenancyDeps,
  userId: string,
  correlationId: string,
) {
  return runWithContext(
    { actor: { kind: 'system', job: 'membership-directory' }, correlationId },
    async () => {
      const memberships = await deps.models.Membership.find({ userId, status: 'active' })
        .setOptions({ crossTenant: 'list own memberships' })
        .lean();
      const orgs = await deps.models.Organization.find({
        _id: trusted({
          $in: memberships.map((m) => m.organizationId),
        }) as unknown as Types.ObjectId,
        status: trusted({ $ne: 'deleted' }) as unknown as OrgStatus,
      }).lean();
      return orgs.map((o) => ({
        organizationId: o._id,
        name: o.name,
        status: o.status,
        role: memberships.find((m) => m.organizationId.equals(o._id))!.role,
      }));
    },
  );
}

/** TEN-003/004: create an invitation. Returns the raw token once (to be emailed by the caller). */
export async function inviteMember(deps: TenancyDeps, input: unknown) {
  const ctx = currentContext();
  const data = parse(inviteInput, input);
  const { actor, tenant } = assertCan(ctx, 'members.manage', {
    constraints: { manageable_role: () => manageableRoles(ctx!.tenant!.role).has(data.role) },
    reauth: REAUTH_TO_GRANT.has(data.role),
    now: deps.now(), // same clock as the rest of the service (tests were wall-clock dependent)
  });
  if (!manageableRoles(tenant.role).has(data.role)) {
    throw new AppError('FORBIDDEN', 'You cannot grant this role', { role: data.role });
  }
  const token = randomBytes(32).toString('base64url');
  const now = deps.now();
  const invitationId = await withTxn(deps.conn, async (session) => {
    // SEC-004: at most 20 invitations per organization per hour (resends included).
    const recent = await deps.models.Invitation.countDocuments(
      {
        organizationId: tenant.organizationId,
        createdAt: trusted({ $gte: new Date(now.getTime() - 60 * 60 * 1000) }) as unknown as Date,
      },
      { session },
    );
    if (recent >= INVITATIONS_PER_HOUR) {
      throw new AppError('RATE_LIMITED', 'Too many invitations sent recently. Try again later.');
    }
    const superseded = await deps.models.Invitation.updateMany(
      { organizationId: tenant.organizationId, email: data.email, status: 'pending' },
      { $set: { status: 'revoked' } },
      { session },
    );
    const [inv] = await deps.models.Invitation.create(
      [
        {
          organizationId: tenant.organizationId,
          email: data.email,
          role: data.role,
          tokenHash: hashToken(deps.tokenKey, token),
          expiresAt: new Date(now.getTime() + INVITATION_TTL_MS),
          invitedBy: actor.userId,
        },
      ],
      { session },
    );
    await recordAudit(
      deps.models,
      ctx!,
      {
        action: 'member.invited',
        target: { kind: 'invitation', id: inv!._id.toString() },
        diff: { role: data.role, supersededInvitations: superseded.modifiedCount },
      },
      session,
      now,
    );
    return inv!._id;
  });
  return { invitationId, token };
}

/**
 * TEN-003: accept an invitation; token single-use, expiring, bound to the verified email.
 * Re-validates at acceptance that the organization is active and that the inviter is still
 * an active member allowed to grant the role (5a F14).
 */
export async function acceptInvitation(
  deps: TenancyDeps,
  args: {
    token: string;
    userId: string;
    email: string;
    emailVerified: boolean;
    correlationId: string;
  },
) {
  if (!args.emailVerified) throw new AppError('FORBIDDEN', 'Verify your email address first');
  const now = deps.now();
  const inv = await runWithContext(
    { actor: { kind: 'system', job: 'tenant-resolution' }, correlationId: args.correlationId },
    () =>
      deps.models.Invitation.findOne({ tokenHash: hashToken(deps.tokenKey, args.token) })
        .setOptions({ crossTenant: 'invitation lookup by token' })
        .lean(),
  );
  if (!inv || inv.status === 'revoked' || inv.status === 'accepted') {
    throw new AppError('NOT_FOUND', 'Invitation not found');
  }
  if (inv.status === 'expired' || inv.expiresAt.getTime() <= now.getTime()) {
    throw new AppError('CONFLICT', 'This invitation has expired', { reason: 'expired' });
  }
  if (inv.email !== args.email.toLowerCase()) {
    throw new AppError('FORBIDDEN', 'This invitation was sent to a different email address');
  }
  const org = await deps.models.Organization.findById(inv.organizationId).lean();
  if (!org || org.status !== 'active') throw new AppError('NOT_FOUND', 'Invitation not found');

  const ctx: RequestContext = {
    actor: {
      kind: 'user',
      userId: args.userId,
      sessionId: 'invitation-acceptance',
      emailVerified: true,
      mfaVerified: false,
    },
    tenant: {
      organizationId: inv.organizationId,
      role: inv.role,
      membershipId: new Types.ObjectId(),
      requireMfaForAll: org.settings.requireMfaForAll,
    },
    correlationId: args.correlationId,
  };
  return runWithContext(ctx, () =>
    withTxn(deps.conn, async (session) => {
      await lockOrganization(deps, inv.organizationId, session);
      const inviter = await deps.models.Membership.findOne(
        { organizationId: inv.organizationId, userId: inv.invitedBy, status: 'active' },
        null,
        { session },
      ).lean();
      if (!inviter || !manageableRoles(inviter.role).has(inv.role)) {
        throw new AppError('NOT_FOUND', 'Invitation not found');
      }
      const claimed = await deps.models.Invitation.updateOne(
        {
          _id: inv._id,
          organizationId: inv.organizationId,
          status: 'pending',
          expiresAt: trusted({ $gt: now }),
        },
        { $set: { status: 'accepted', acceptedBy: args.userId } },
        { session },
      );
      if (claimed.modifiedCount !== 1) throw new AppError('NOT_FOUND', 'Invitation not found');
      const existing = await deps.models.Membership.findOne(
        { organizationId: inv.organizationId, userId: args.userId },
        null,
        { session },
      ).lean();
      let membershipId: Types.ObjectId;
      if (existing && existing.status !== 'removed') {
        throw new AppError('CONFLICT', 'You are already a member of this organization');
      } else if (existing) {
        membershipId = existing._id;
        await deps.models.Membership.updateOne(
          { _id: existing._id, organizationId: inv.organizationId, version: existing.version },
          {
            $set: { status: 'active', role: inv.role, grantedBy: inv.invitedBy },
            $inc: { version: 1 },
          },
          { session },
        );
      } else {
        membershipId = ctx.tenant!.membershipId;
        try {
          await deps.models.Membership.create(
            [
              {
                _id: membershipId,
                organizationId: inv.organizationId,
                userId: args.userId,
                role: inv.role,
                status: 'active',
                grantedBy: inv.invitedBy,
              },
            ],
            { session },
          );
        } catch (err) {
          if (isDuplicateKeyError(err)) {
            throw new AppError('CONFLICT', 'You are already a member of this organization');
          }
          throw err;
        }
      }
      await recordAudit(
        deps.models,
        ctx,
        {
          action: 'member.joined',
          target: { kind: 'membership', id: membershipId.toString() },
          diff: { role: inv.role },
        },
        session,
        now,
      );
      return { organizationId: inv.organizationId, membershipId, role: inv.role };
    }),
  );
}

async function loadTarget(
  deps: TenancyDeps,
  tenant: TenantContext,
  membershipId: string,
): Promise<MembershipDoc> {
  if (!Types.ObjectId.isValid(membershipId)) throw new AppError('NOT_FOUND', 'Member not found');
  const target = await deps.models.Membership.findOne({
    _id: new Types.ObjectId(membershipId),
    organizationId: tenant.organizationId,
  }).lean();
  if (!target || target.status === 'removed') throw new AppError('NOT_FOUND', 'Member not found');
  return target;
}

async function assertNotLastOwner(
  deps: TenancyDeps,
  tenant: TenantContext,
  target: MembershipDoc,
  session: ClientSession,
) {
  if (target.role !== 'organization_owner') return;
  const owners = await deps.models.Membership.countDocuments(
    { organizationId: tenant.organizationId, role: 'organization_owner', status: 'active' },
    { session },
  );
  if (owners <= 1) {
    throw new AppError('CONFLICT', 'An organization must keep at least one owner', {
      reason: 'last_owner',
    });
  }
}

/** TEN-004: change a member's role with grant restrictions, no self-change, last-owner protection. */
export async function changeMemberRole(
  deps: TenancyDeps,
  args: { membershipId: string; role: Role },
) {
  const ctx = currentContext();
  const role = parse(z.enum(ROLES), args.role);
  const preTenant = ctx?.tenant;
  const { actor, tenant } = assertCan(ctx, 'members.manage', {
    constraints: { manageable_role: () => manageableRoles(preTenant!.role).has(role) },
    reauth: REAUTH_TO_GRANT.has(role),
    now: deps.now(),
  });
  const target = await loadTarget(deps, tenant, args.membershipId);
  if (target.userId === actor.userId) {
    throw new AppError('FORBIDDEN', 'You cannot change your own role');
  }
  const manageable = manageableRoles(tenant.role);
  if (!manageable.has(target.role) || !manageable.has(role)) {
    throw new AppError('FORBIDDEN', 'You cannot manage this member');
  }
  if (target.role === role) return { changed: false };
  const now = deps.now();
  await withTxn(deps.conn, async (session) => {
    await lockOrganization(deps, tenant.organizationId, session);
    if (role !== 'organization_owner') await assertNotLastOwner(deps, tenant, target, session);
    const res = await deps.models.Membership.updateOne(
      { _id: target._id, organizationId: tenant.organizationId, version: target.version },
      { $set: { role, grantedBy: actor.userId }, $inc: { version: 1 } },
      { session },
    );
    if (res.modifiedCount !== 1) {
      throw new AppError('CONFLICT', 'Member changed concurrently; reload and retry');
    }
    await recordAudit(
      deps.models,
      ctx!,
      {
        action: 'member.role_changed',
        target: { kind: 'membership', id: target._id.toString() },
        diff: { from: target.role, to: role },
      },
      session,
      now,
    );
  });
  await deps.onAccessReduced(target.userId, tenant.organizationId);
  return { changed: true };
}

/** TEN-005 / SM-008: suspend, reactivate or remove a member. */
export async function setMemberStatus(
  deps: TenancyDeps,
  args: { membershipId: string; status: 'active' | 'suspended' | 'removed' },
) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'members.manage', {
    constraints: { manageable_role: () => manageableRoles(ctx!.tenant!.role).size > 0 },
  });
  const target = await loadTarget(deps, tenant, args.membershipId);
  if (target.userId === actor.userId) {
    throw new AppError('FORBIDDEN', 'You cannot change your own membership here');
  }
  if (!manageableRoles(tenant.role).has(target.role)) {
    throw new AppError('FORBIDDEN', 'You cannot manage this member');
  }
  membershipSM.assertTransition(target.status, args.status);
  const now = deps.now();
  await withTxn(deps.conn, async (session) => {
    await lockOrganization(deps, tenant.organizationId, session);
    if (args.status !== 'active') await assertNotLastOwner(deps, tenant, target, session);
    const res = await deps.models.Membership.updateOne(
      {
        _id: target._id,
        organizationId: tenant.organizationId,
        version: target.version,
        status: target.status,
      },
      { $set: { status: args.status }, $inc: { version: 1 } },
      { session },
    );
    if (res.modifiedCount !== 1) {
      throw new AppError('CONFLICT', 'Member changed concurrently; reload and retry');
    }
    await recordAudit(
      deps.models,
      ctx!,
      {
        action: `member.${args.status}`,
        target: { kind: 'membership', id: target._id.toString() },
        diff: { from: target.status, to: args.status },
      },
      session,
      now,
    );
  });
  if (args.status !== 'active') await deps.onAccessReduced(target.userId, tenant.organizationId);
  return { status: args.status };
}

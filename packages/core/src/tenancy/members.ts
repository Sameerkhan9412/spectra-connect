import { trusted, withTxn } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import { Types } from 'mongoose';
import { recordAudit } from '../audit';
import { decide } from '../authz/matrix';
import { assertCan } from '../authz/policy';
import { manageableRoles, type Role } from '../authz/roles';
import { currentContext } from '../context';
import type { MembershipStatus } from '../models';
import type { TenancyDeps } from './service';

export interface MemberView {
  membershipId: string;
  userId: string;
  role: Role;
  status: MembershipStatus;
  isSelf: boolean;
  /** Whether the current actor may change this member (TEN-004); drives the UI only. */
  manageable: boolean;
}

export interface InvitationView {
  invitationId: string;
  email: string;
  role: Role;
  expiresAt: Date;
  manageable: boolean;
}

/** Team page data (members.view for all roles; pending invitations only for managers). */
export async function listMembers(deps: TenancyDeps): Promise<{
  members: MemberView[];
  invitations: InvitationView[];
  grantableRoles: Role[];
}> {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'members.view');
  const manageable = manageableRoles(tenant.role);
  const canManage = decide(tenant.role, 'members.manage').kind !== 'deny';
  const memberships = await deps.models.Membership.find({
    organizationId: tenant.organizationId,
    status: trusted({ $in: ['active', 'suspended'] }) as unknown as MembershipStatus,
  })
    .sort({ createdAt: 1 })
    .lean();
  const members = memberships.map((m) => ({
    membershipId: m._id.toString(),
    userId: m.userId,
    role: m.role,
    status: m.status,
    isSelf: m.userId === actor.userId,
    manageable: canManage && m.userId !== actor.userId && manageable.has(m.role),
  }));
  let invitations: InvitationView[] = [];
  if (canManage) {
    const pending = await deps.models.Invitation.find({
      organizationId: tenant.organizationId,
      status: 'pending',
    })
      .sort({ createdAt: -1 })
      .lean();
    const now = deps.now().getTime();
    invitations = pending
      .filter((i) => i.expiresAt.getTime() > now)
      .map((i) => ({
        invitationId: i._id.toString(),
        email: i.email,
        role: i.role,
        expiresAt: i.expiresAt,
        manageable: manageable.has(i.role),
      }));
  }
  return { members, invitations, grantableRoles: canManage ? [...manageable] : [] };
}

/** TEN-003: revoke a pending invitation. */
export async function revokeInvitation(deps: TenancyDeps, args: { invitationId: string }) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'members.manage', {
    constraints: { manageable_role: () => manageableRoles(ctx!.tenant!.role).size > 0 },
  });
  if (!Types.ObjectId.isValid(args.invitationId))
    throw new AppError('NOT_FOUND', 'Invitation not found');
  const id = new Types.ObjectId(args.invitationId);
  const inv = await deps.models.Invitation.findOne({
    _id: id,
    organizationId: tenant.organizationId,
  }).lean();
  if (!inv || inv.status !== 'pending') throw new AppError('NOT_FOUND', 'Invitation not found');
  if (!manageableRoles(tenant.role).has(inv.role)) {
    throw new AppError('FORBIDDEN', 'You cannot manage this invitation');
  }
  const now = deps.now();
  await withTxn(deps.conn, async (session) => {
    const res = await deps.models.Invitation.updateOne(
      { _id: id, organizationId: tenant.organizationId, status: 'pending' },
      { $set: { status: 'revoked' } },
      { session },
    );
    if (res.modifiedCount !== 1) throw new AppError('NOT_FOUND', 'Invitation not found');
    await recordAudit(
      deps.models,
      ctx!,
      { action: 'invitation.revoked', target: { kind: 'invitation', id: args.invitationId } },
      session,
      now,
    );
  });
}

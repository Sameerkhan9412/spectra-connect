import { listMembers, runWithContext } from '@spectra/core';
import { ObjectId } from 'mongodb';
import { redirect } from 'next/navigation';
import { Badge, Card, ROLE_LABELS } from '@/components/ui';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';
import { InviteForm, InvitationRow, MemberActions } from './team-client';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Team' };

const DATE = new Intl.DateTimeFormat('en-IN', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  timeZone: 'Asia/Kolkata',
});

/** UX_SPEC §5.10 Team (TEN-003…005). */
export default async function TeamPage() {
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  const rt = await getRuntime();
  const data = await runWithContext(r.ctx, () => listMembers(rt.tenancy));

  // Display names come from the identity store (Better Auth users), by id only.
  const ids = data.members
    .map((m) => m.userId)
    .filter((id) => ObjectId.isValid(id))
    .map((id) => new ObjectId(id));
  const users = await rt.db
    .collection('user')
    .find({ _id: { $in: ids } }, { projection: { name: 1, email: 1, twoFactorEnabled: 1 } })
    .toArray();
  const byId = new Map(users.map((u) => [u._id.toString(), u]));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Team</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          People who can access this organization.
        </p>
      </div>

      {data.grantableRoles.length > 0 && (
        <Card>
          <h2 className="font-semibold">Invite a member</h2>
          <InviteForm
            roles={data.grantableRoles.map((role) => ({ role, label: ROLE_LABELS[role] ?? role }))}
          />
        </Card>
      )}

      <Card className="!p-0">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Members</caption>
          <thead className="border-b border-border bg-surface-muted text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th scope="col" className="px-4 py-3">
                Member
              </th>
              <th scope="col" className="px-4 py-3">
                Role
              </th>
              <th scope="col" className="hidden px-4 py-3 sm:table-cell">
                Status
              </th>
              <th scope="col" className="hidden px-4 py-3 md:table-cell">
                2FA
              </th>
              <th scope="col" className="px-4 py-3">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {data.members.map((m) => {
              const u = byId.get(m.userId);
              return (
                <tr key={m.membershipId} className="border-b border-border last:border-0">
                  <td className="px-4 py-3">
                    <p className="font-medium">
                      {String(u?.name ?? 'Unknown user')}
                      {m.isSelf && <span className="text-muted-foreground"> (you)</span>}
                    </p>
                    <p className="text-xs text-muted-foreground">{String(u?.email ?? '')}</p>
                  </td>
                  <td className="px-4 py-3">{ROLE_LABELS[m.role]}</td>
                  <td className="hidden px-4 py-3 sm:table-cell">
                    <Badge tone={m.status === 'active' ? 'success' : 'warning'}>
                      {m.status === 'active' ? 'Active' : 'Suspended'}
                    </Badge>
                  </td>
                  <td className="hidden px-4 py-3 md:table-cell">
                    <Badge tone={u?.twoFactorEnabled ? 'success' : 'neutral'}>
                      {u?.twoFactorEnabled ? 'On' : 'Off'}
                    </Badge>
                  </td>
                  <td className="px-4 py-3 text-right">
                    {m.manageable ? (
                      <MemberActions
                        membershipId={m.membershipId}
                        name={String(u?.name ?? 'this member')}
                        role={m.role}
                        status={m.status}
                        roles={data.grantableRoles.map((role) => ({
                          role,
                          label: ROLE_LABELS[role] ?? role,
                        }))}
                      />
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Card>

      {data.invitations.length > 0 && (
        <Card>
          <h2 className="font-semibold">Pending invitations</h2>
          <ul className="mt-3 divide-y divide-border">
            {data.invitations.map((i) => (
              <InvitationRow
                key={i.invitationId}
                invitationId={i.invitationId}
                email={i.email}
                roleLabel={ROLE_LABELS[i.role] ?? i.role}
                expires={DATE.format(i.expiresAt)}
                manageable={i.manageable}
              />
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

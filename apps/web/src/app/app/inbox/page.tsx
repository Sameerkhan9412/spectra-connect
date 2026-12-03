import { decide, listConversations, listMembers, runWithContext } from '@spectra/core';
import { ObjectId } from 'mongodb';
import { redirect } from 'next/navigation';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';
import { InboxClient } from './inbox-client';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Inbox' };

/** UX 5.4 shared inbox (INBOX-001…010). */
export default async function InboxPage() {
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  const role = r.ctx.tenant!.role;
  if (decide(role, 'inbox.view').kind === 'deny') redirect('/app');
  const rt = await getRuntime();
  const list = await runWithContext(r.ctx, () => listConversations(rt.inbox, {}));
  const members = await runWithContext(r.ctx, () => listMembers(rt.tenancy));
  // Display names from the identity store, by id only; only people who can use the inbox.
  const agents = members.members.filter(
    (m) => m.status === 'active' && decide(m.role, 'inbox.view').kind !== 'deny',
  );
  const users = await rt.db
    .collection('user')
    .find(
      {
        _id: {
          $in: agents
            .map((m) => m.userId)
            .filter((i) => ObjectId.isValid(i))
            .map((i) => new ObjectId(i)),
        },
      },
      { projection: { name: 1 } },
    )
    .toArray();
  const names = Object.fromEntries(
    users.map((u) => [u._id.toString(), String(u.name ?? 'Member')]),
  );
  return (
    <InboxClient
      initial={list}
      me={r.session.userId}
      agents={agents.map((a) => ({ id: a.userId, name: names[a.userId] ?? 'Member' }))}
      canSimulate={
        rt.config.WHATSAPP_PROVIDER === 'mock' &&
        (rt.config.APP_ENV === 'development' || rt.config.APP_ENV === 'test')
      }
    />
  );
}

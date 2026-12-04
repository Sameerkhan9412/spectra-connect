import { listMyNotifications, runWithContext } from '@spectra/core';
import { redirect } from 'next/navigation';
import { Badge, Button, Card } from '@/components/ui';
import { markAllReadAction, openNotificationAction } from '@/server/notification-actions';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Notifications' };

/** NOTIF-002: the signed-in member's notifications in this organization. */
export default async function NotificationsPage() {
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  const rt = await getRuntime();
  const items = await runWithContext(r.ctx, () => listMyNotifications(rt.notify, { limit: 50 }));
  const unread = items.filter((i) => !i.read).length;
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">Notifications</h1>
        {unread > 0 && (
          <form action={markAllReadAction}>
            <Button variant="secondary" size="sm" type="submit">
              Mark all as read
            </Button>
          </form>
        )}
      </div>
      <p className="text-sm text-muted-foreground">
        Account and billing notices for your role in this organization. Notices are kept for 90
        days.
      </p>
      {items.length === 0 ? (
        <Card>
          <p className="text-sm text-muted-foreground">No notifications yet.</p>
        </Card>
      ) : (
        <ul className="space-y-2" aria-label="Notifications">
          {items.map((n) => (
            <li key={n.id}>
              <form action={openNotificationAction}>
                <input type="hidden" name="id" value={n.id} />
                <button
                  type="submit"
                  className={`w-full rounded-2xl border p-4 text-left hover:bg-surface-muted ${n.read ? 'border-border bg-surface' : 'border-brand bg-brand-soft'}`}
                >
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold">{n.title}</span>
                    {!n.read && <Badge tone="brand">New</Badge>}
                  </span>
                  <span className="mt-1 block text-sm">{n.body}</span>
                  <span className="mt-1 block text-xs text-muted-foreground">
                    {new Date(n.createdAt).toLocaleString('en-IN', { timeZone: 'UTC' })} UTC
                  </span>
                </button>
              </form>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

import { opsOverview } from '@spectra/core';
import { Card } from '@/components/ui';
import { replayAction } from '@/server/admin-actions';
import { AdminForm, TextArea } from './admin-form';
import { adminRead } from './data';

/** ADMIN-008: queues, dead jobs, webhook backlog, open cases. */
export default async function AdminOpsPage() {
  const ops = await adminRead((rt) => opsOverview(rt.admin));
  return (
    <>
      <h1 className="text-2xl font-semibold">Operations</h1>
      <div className="grid gap-3 sm:grid-cols-3">
        <Card>
          <p className="text-sm text-muted-foreground">Dead jobs</p>
          <p className="text-2xl font-semibold" data-testid="dead-count">
            {ops.dead.length}
          </p>
        </Card>
        <Card>
          <p className="text-sm text-muted-foreground">Webhooks waiting or failed</p>
          <p className="text-2xl font-semibold">
            {(ops.webhooks.received ?? 0) + (ops.webhooks.failed ?? 0)}
          </p>
          <p className="text-xs text-muted-foreground">
            Quarantined: {ops.webhooks.quarantined ?? 0}
          </p>
        </Card>
        <Card>
          <p className="text-sm text-muted-foreground">Open reconciliation cases</p>
          <p className="text-2xl font-semibold">{ops.openCases}</p>
        </Card>
      </div>
      <Card>
        <h2 className="mb-3 font-semibold">Queues</h2>
        {ops.queues.length === 0 ? (
          <p className="text-sm text-muted-foreground">No queued work.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th className="py-1 pr-3">Job</th>
                  <th className="py-1 pr-3">State</th>
                  <th className="py-1 pr-3">Count</th>
                  <th className="py-1">Oldest (min)</th>
                </tr>
              </thead>
              <tbody>
                {ops.queues.map((q) => (
                  <tr key={`${q.type}:${q.status}`} className="border-t border-border">
                    <td className="py-1 pr-3">{q.type}</td>
                    <td className="py-1 pr-3">{q.status}</td>
                    <td className="py-1 pr-3">{q.count}</td>
                    <td className="py-1">{q.oldestMinutes}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {ops.dead.length > 0 && (
        <Card>
          <h2 className="mb-3 font-semibold">Dead jobs</h2>
          <ul className="space-y-4">
            {ops.dead.map((d) => (
              <li key={d.id} className="space-y-2 border-t border-border pt-3 text-sm">
                <p>
                  <span className="font-medium">{d.type}</span> · {d.attempts} attempts ·{' '}
                  <span className="text-muted-foreground">
                    {d.lastError || 'no error recorded'}
                  </span>
                </p>
                <AdminForm
                  action={replayAction}
                  submitLabel="Run again"
                  variant="secondary"
                  label={`Run ${d.type} again`}
                >
                  <input type="hidden" name="eventId" value={d.id} />
                  <TextArea id={`replay-${d.id}`} name="reason" label="Reason" required />
                </AdminForm>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}

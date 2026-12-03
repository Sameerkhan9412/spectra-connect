import { CheckIcon } from '@/components/icons';
import { Card } from '@/components/ui';
import { getRequestContext } from '@/server/session';

export const metadata = { title: 'Overview' };

/** Overview (REPORT-001 arrives with messaging data; TEN-011 checklist now). */
export default async function OverviewPage() {
  const r = await getRequestContext();
  const steps = [
    { label: 'Email verified', done: r.kind === 'ready' && r.session.emailVerified },
    { label: 'Two-factor authentication', done: r.kind === 'ready' && r.session.twoFactorEnabled },
    { label: 'Organization created', done: r.kind === 'ready' },
    { label: 'Subscription', done: false },
    { label: 'Connect WhatsApp', done: false },
    { label: 'First template and campaign', done: false },
  ];
  const done = steps.filter((s) => s.done).length;
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">Overview</h1>
      <Card>
        <h2 className="font-semibold">
          Setup checklist ({done}/{steps.length})
        </h2>
        <div className="mt-3 h-2 rounded-full bg-surface-muted" aria-hidden="true">
          <div
            className="h-2 rounded-full bg-brand"
            style={{ width: `${(done / steps.length) * 100}%` }}
          />
        </div>
        <ul className="mt-4 grid gap-2 sm:grid-cols-2">
          {steps.map((s) => (
            <li key={s.label} className="flex items-center gap-2 text-sm">
              <span
                className={`grid size-5 place-items-center rounded-full ${s.done ? 'bg-success-soft text-success' : 'bg-surface-muted text-muted-foreground'}`}
              >
                {s.done ? <CheckIcon width={14} height={14} /> : null}
              </span>
              <span className={s.done ? '' : 'text-muted-foreground'}>
                {s.label}
                {s.done ? '' : ' (coming in a later build)'}
              </span>
            </li>
          ))}
        </ul>
      </Card>
      <p className="text-sm text-muted-foreground">
        Messaging statistics, wallet balance and campaigns appear here once those features are
        built.
      </p>
    </div>
  );
}

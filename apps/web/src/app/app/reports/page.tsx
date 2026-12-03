import { decide, runWithContext, usageReport } from '@spectra/core';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Card } from '@/components/ui';
import { inr } from '@/lib/money';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Reports' };

const PERIODS = [7, 30, 90] as const;
const CATEGORY: Record<string, string> = {
  marketing: 'Marketing',
  utility: 'Utility',
  authentication: 'Authentication',
  service: 'Service (replies)',
};

/** REPORT-003/004: usage and spend by day (organization timezone) and category. */
export default async function ReportsPage({
  searchParams,
}: {
  searchParams: Promise<{ days?: string }>;
}) {
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  const role = r.ctx.tenant!.role;
  if (decide(role, 'reports.view').kind === 'deny' || role === 'support_agent') redirect('/app');
  const sp = await searchParams;
  const days = PERIODS.find((p) => String(p) === sp.days) ?? 30;
  const rt = await getRuntime();
  const u = await runWithContext(r.ctx, () => usageReport(rt.campaigns, { days }));
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">Usage and spend</h1>
      <nav aria-label="Period" className="flex gap-2 text-sm">
        {PERIODS.map((p) => (
          <Link
            key={p}
            href={`/app/reports?days=${p}`}
            aria-current={p === days ? 'page' : undefined}
            className={`rounded-lg border px-3 py-1.5 ${p === days ? 'border-brand bg-brand-soft font-semibold text-brand-soft-foreground' : 'border-border'}`}
          >
            Last {p} days
          </Link>
        ))}
      </nav>
      <p className="text-sm text-muted-foreground">
        Charged amounts are final. Reserved amounts are held for messages whose outcome is not known
        yet and are returned if the message is not billable. Days follow {u.timezone}.
      </p>
      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <caption className="sr-only">Messages and spend by day and category</caption>
            <thead>
              <tr className="text-left text-muted-foreground">
                <th className="py-1 pr-3">Day</th>
                <th className="py-1 pr-3">Category</th>
                <th className="py-1 pr-3 text-right">Messages</th>
                <th className="py-1 pr-3 text-right">Charged</th>
                <th className="py-1 pr-3 text-right">Reserved</th>
                <th className="py-1 text-right">Not charged</th>
              </tr>
            </thead>
            <tbody>
              {u.rows.map((row) => (
                <tr key={`${row.day}:${row.category}`} className="border-t border-border">
                  <td className="py-1 pr-3">{row.day}</td>
                  <td className="py-1 pr-3">{CATEGORY[row.category] ?? row.category}</td>
                  <td className="py-1 pr-3 text-right">{row.messages}</td>
                  <td className="py-1 pr-3 text-right">{inr(row.settledPaise)}</td>
                  <td className="py-1 pr-3 text-right">{inr(row.reservedPaise)}</td>
                  <td className="py-1 text-right">{row.released}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-border font-semibold">
                <td className="py-1 pr-3" colSpan={2}>
                  Total
                </td>
                <td className="py-1 pr-3 text-right">{u.total.messages}</td>
                <td className="py-1 pr-3 text-right" data-testid="total-charged">
                  {inr(u.total.settledPaise)}
                </td>
                <td className="py-1 pr-3 text-right">{inr(u.total.reservedPaise)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
        {u.rows.length === 0 && (
          <p className="text-sm text-muted-foreground">No messages in this period.</p>
        )}
      </Card>
    </div>
  );
}

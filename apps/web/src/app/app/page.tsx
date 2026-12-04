import { decide, overviewReport, runWithContext } from '@spectra/core';
import Link from 'next/link';
import { Card } from '@/components/ui';
import { inr } from '@/lib/money';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Overview' };

const PERIODS = [7, 30, 90] as const;
const nf = new Intl.NumberFormat('en-IN');

/**
 * REPORT-001: messages, spend, balance and active campaigns for a period, from authoritative
 * records. Pending and unknown outcomes are shown on their own, never as delivered (REPORT-005).
 */
export default async function OverviewPage({
  searchParams,
}: {
  searchParams: Promise<{ days?: string }>;
}) {
  const r = await getRequestContext();
  if (r.kind !== 'ready') return null;
  const sp = await searchParams;
  const days = PERIODS.find((p) => String(p) === sp.days) ?? 30;
  const canReports = decide(r.ctx.tenant!.role, 'reports.view').kind !== 'deny';
  const rt = await getRuntime();
  const o = canReports
    ? await runWithContext(r.ctx, () => overviewReport(rt.campaigns, { days }))
    : null;
  const tiles: { label: string; value: number; hint?: string }[] = o
    ? [
        {
          label: 'Delivered',
          value: (o.counts.delivered ?? 0) + (o.counts.read ?? 0),
          hint: `Read: ${nf.format(o.counts.read ?? 0)}`,
        },
        { label: 'Sent, not yet delivered', value: o.counts.sent ?? 0 },
        { label: 'Waiting to send', value: o.counts.pending ?? 0 },
        { label: 'Failed', value: o.counts.failed ?? 0 },
        {
          label: 'Outcome unknown',
          value: o.counts.unknown ?? 0,
          hint: 'Not confirmed by WhatsApp; never counted as delivered',
        },
        { label: 'Received', value: o.received },
      ]
    : [];
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h1 className="text-2xl font-bold">Overview</h1>
        {o && (
          <nav aria-label="Period" className="flex gap-2 text-sm">
            {PERIODS.map((p) => (
              <Link
                key={p}
                href={`/app?days=${p}`}
                aria-current={p === days ? 'page' : undefined}
                className={`rounded-lg border px-3 py-1.5 ${p === days ? 'border-brand bg-brand-soft font-semibold text-brand-soft-foreground' : 'border-border'}`}
              >
                Last {p} days
              </Link>
            ))}
          </nav>
        )}
      </div>
      {o ? (
        <>
          <p className="text-sm text-muted-foreground">
            {nf.format(o.sent)} messages attempted in the last {o.days} days · times in {o.timezone}
          </p>
          <ul className="grid gap-3 sm:grid-cols-3" aria-label="Message outcomes">
            {tiles.map((t) => (
              <li key={t.label}>
                <Card>
                  <p className="text-sm text-muted-foreground">{t.label}</p>
                  <p className="text-2xl font-semibold" data-testid={`stat-${t.label}`}>
                    {nf.format(t.value)}
                  </p>
                  {t.hint && <p className="text-xs text-muted-foreground">{t.hint}</p>}
                </Card>
              </li>
            ))}
          </ul>
          <div className="grid gap-3 sm:grid-cols-3">
            {o.money && (
              <>
                <Card>
                  <p className="text-sm text-muted-foreground">Spent on messages (charged)</p>
                  <p className="text-2xl font-semibold" data-testid="stat-spend">
                    {inr(o.money.spendPaise)}
                  </p>
                </Card>
                <Card>
                  <p className="text-sm text-muted-foreground">Available balance</p>
                  <p className="text-2xl font-semibold">{inr(o.money.availablePaise)}</p>
                  <p className="text-xs text-muted-foreground">
                    Reserved {inr(o.money.reservedPaise)}
                    {o.money.outstandingPaise !== '0'
                      ? ` · owed ${inr(o.money.outstandingPaise)}`
                      : ''}
                  </p>
                </Card>
              </>
            )}
            {o.activeCampaigns !== null && (
              <Card>
                <p className="text-sm text-muted-foreground">Active campaigns</p>
                <p className="text-2xl font-semibold">{o.activeCampaigns}</p>
              </Card>
            )}
          </div>
          {o.money && (
            <p className="text-sm">
              <Link href="/app/reports" className="text-brand underline">
                Usage and spend by day
              </Link>
            </p>
          )}
        </>
      ) : (
        <Card>
          <p className="text-sm">Welcome. Use the menu to get started.</p>
        </Card>
      )}
    </div>
  );
}

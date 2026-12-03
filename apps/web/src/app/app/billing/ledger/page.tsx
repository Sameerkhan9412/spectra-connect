import { ENTRY_TYPES } from '@spectra/billing-math';
import { decide, ENTRY_LABELS, listLedger, runWithContext } from '@spectra/core';
import { AppError } from '@spectra/shared-types';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Alert, Button, Card } from '@/components/ui';
import { inr } from '@/lib/money';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';
import { BillingTabs } from '../tabs';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Ledger' };

type Search = { type?: string; from?: string; to?: string; before?: string };

/** BILL-018: ledger with filters and CSV export (owner, admin read-only, billing manager). */
export default async function LedgerPage({ searchParams }: { searchParams: Promise<Search> }) {
  const sp = await searchParams;
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  const role = r.ctx.tenant!.role;
  if (decide(role, 'wallet.view_ledger').kind === 'deny') redirect('/app/billing');
  const rt = await getRuntime();
  const filter = {
    ...(sp.type ? { type: sp.type } : {}),
    ...(sp.from ? { from: sp.from } : {}),
    ...(sp.to ? { to: sp.to } : {}),
  };
  let error: string | null = null;
  let page: Awaited<ReturnType<typeof listLedger>> = { entries: [], nextBeforeSeq: null };
  try {
    page = await runWithContext(r.ctx, () =>
      listLedger(rt.billing, { ...filter, ...(sp.before ? { beforeSeq: sp.before } : {}) }),
    );
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    error = 'Check the filter values.';
  }
  const qs = (extra: Record<string, string>) =>
    new URLSearchParams({ ...filter, ...extra }).toString();
  const can = {
    viewLedger: true,
    viewSubscription: decide(role, 'subscription.view').kind === 'allow',
  };

  return (
    <div className="max-w-5xl space-y-6">
      <h1 className="text-2xl font-bold">Ledger</h1>
      <BillingTabs current="/app/billing/ledger" can={can} />
      <Card className="p-4">
        <form method="get" className="flex flex-wrap items-end gap-3">
          <div className="space-y-1.5">
            <label htmlFor="type" className="block text-sm font-medium">
              Type
            </label>
            <select
              id="type"
              name="type"
              defaultValue={sp.type ?? ''}
              className="rounded-lg border border-border bg-surface px-3 py-2.5 text-base md:text-sm"
            >
              <option value="">All</option>
              {ENTRY_TYPES.map((t) => (
                <option key={t} value={t}>
                  {ENTRY_LABELS[t]}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="from" className="block text-sm font-medium">
              From
            </label>
            <input
              id="from"
              name="from"
              type="date"
              defaultValue={sp.from ?? ''}
              className="rounded-lg border border-border bg-surface px-3 py-2 text-base md:text-sm"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="to" className="block text-sm font-medium">
              To
            </label>
            <input
              id="to"
              name="to"
              type="date"
              defaultValue={sp.to ?? ''}
              className="rounded-lg border border-border bg-surface px-3 py-2 text-base md:text-sm"
            />
          </div>
          <Button type="submit" variant="secondary">
            Apply
          </Button>
          <a
            href={`/app/billing/ledger/export?${qs({})}`}
            className="ml-auto text-sm font-semibold text-brand hover:underline"
          >
            Export CSV
          </a>
        </form>
      </Card>
      {error && <Alert tone="danger">{error}</Alert>}
      <Card className="p-0">
        {/* Scrollable on small screens; focusable so keyboard users can scroll it (WCAG 2.1.1,
            axe scrollable-region-focusable), which jsx-a11y does not know about. */}
        {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
        <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Ledger entries">
          <table className="w-full min-w-[640px] text-sm">
            <caption className="sr-only">Wallet ledger, newest first</caption>
            <thead>
              <tr className="border-b border-border text-left text-muted-foreground">
                <th scope="col" className="px-4 py-2 font-medium">
                  Date
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  Type
                </th>
                <th scope="col" className="px-4 py-2 text-right font-medium">
                  Amount
                </th>
                <th scope="col" className="px-4 py-2 text-right font-medium">
                  Available after
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  Reference
                </th>
              </tr>
            </thead>
            <tbody>
              {page.entries.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-muted-foreground">
                    No entries.
                  </td>
                </tr>
              )}
              {page.entries.map((e) => (
                <tr key={e.seq} className="border-b border-border last:border-0">
                  <td className="px-4 py-2 whitespace-nowrap">
                    {new Date(e.at).toLocaleString('en-IN')}
                  </td>
                  <td className="px-4 py-2">{e.label}</td>
                  <td className="px-4 py-2 text-right tabular-nums">
                    {BigInt(e.availableDeltaPaise) > 0n ? '+' : ''}
                    {inr(e.availableDeltaPaise)}
                  </td>
                  <td className="px-4 py-2 text-right tabular-nums">
                    {inr(e.availableAfterPaise)}
                  </td>
                  <td className="px-4 py-2 text-muted-foreground">
                    {e.reference}{' '}
                    <span className="font-mono text-xs">{e.referenceId.slice(-10)}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      {page.nextBeforeSeq && (
        <Link
          href={`/app/billing/ledger?${qs({ before: String(page.nextBeforeSeq) })}`}
          className="text-sm font-semibold text-brand hover:underline"
        >
          Older entries
        </Link>
      )}
    </div>
  );
}

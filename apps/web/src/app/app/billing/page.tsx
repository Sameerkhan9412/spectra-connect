import { decide, getHeldFunds, getWalletSummary, runWithContext } from '@spectra/core';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Alert, Badge, Card } from '@/components/ui';
import { inr } from '@/lib/money';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';
import { HeldFunds } from './held-funds';
import { BillingTabs } from './tabs';
import { ThresholdForm } from './threshold-form';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Billing' };

const CATEGORY: Record<string, string> = {
  marketing: 'Marketing',
  utility: 'Utility',
  authentication: 'Authentication',
  service: 'Service (replies)',
};

/** UX 5.9 wallet: balances with explanations, threshold, recent activity, prices (BILL-010/017/018). */
export default async function BillingPage() {
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  if (decide(r.ctx.tenant!.role, 'wallet.view_balance').kind === 'deny') redirect('/app');
  const rt = await getRuntime();
  const w = await runWithContext(r.ctx, () => getWalletSummary(rt.billing));
  const held = await runWithContext(r.ctx, () => getHeldFunds(rt.campaigns));
  const owed = BigInt(w.outstandingPaise) > 0n;

  return (
    <div className="max-w-4xl space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Billing</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Message credits for this organization. Prices exclude GST.
          </p>
        </div>
        {w.can.recharge && (
          <Link
            href="/app/billing/recharge"
            className="inline-flex items-center rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-brand-foreground hover:bg-brand-hover"
          >
            Recharge
          </Link>
        )}
      </div>
      <BillingTabs current="/app/billing" can={w.can} />
      {w.paymentsTestMode && <Alert tone="info">Test mode: no real money is charged.</Alert>}
      {owed && (
        <Alert tone="danger">
          Sending is paused until the amount owed ({inr(w.outstandingPaise)}) is cleared. Your next
          recharge clears it first.
        </Alert>
      )}
      {!owed && w.lowBalance && (
        <Alert tone="warning">
          Your balance is below the alert threshold. Recharge to keep sending.
        </Alert>
      )}
      {w.reservationsBlocked && (
        <Alert tone="warning">
          Sending is blocked because the subscription has ended. Existing balance stays in the
          wallet.
        </Alert>
      )}
      {!w.subscription.sendingAllowed && !w.reservationsBlocked && (
        <Alert tone="warning">
          The subscription is not active, so messages cannot be sent.{' '}
          {w.can.viewSubscription && (
            <Link className="underline" href="/app/billing/subscription">
              View subscription
            </Link>
          )}
        </Alert>
      )}

      <p className="text-sm">
        Total balance: <strong data-testid="total-balance">{inr(held.totalPaise)}</strong>{' '}
        <span className="text-muted-foreground">(available, reserved and on hold)</span>
      </p>
      <section aria-labelledby="balances" className="grid gap-3 sm:grid-cols-3">
        <h2 id="balances" className="sr-only">
          Balances
        </h2>
        <Card className="p-5">
          <p className="text-sm text-muted-foreground">Available</p>
          <p className="mt-1 text-2xl font-bold" data-testid="available-balance">
            {inr(w.availablePaise)}
          </p>
          <p className="mt-2 text-xs text-muted-foreground">Can be used for new messages.</p>
        </Card>
        <Card className="p-5">
          <p className="text-sm text-muted-foreground">Reserved for sending</p>
          <p className="mt-1 text-2xl font-bold">{inr(w.reservedPaise)}</p>
          <p className="mt-2 text-xs text-muted-foreground">
            Held for messages on their way. Unused amounts come back automatically.
          </p>
        </Card>
        <Card className="p-5">
          <p className="text-sm text-muted-foreground">On hold</p>
          <p className="mt-1 text-2xl font-bold">{inr(w.holdsPaise)}</p>
          <p className="mt-2 text-xs text-muted-foreground">
            For refunds in progress or payment disputes.
          </p>
        </Card>
      </section>

      <HeldFunds held={held} />

      {w.can.setThreshold && (
        <Card>
          <h2 className="font-semibold">Low-balance alert</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            We alert you once each time the available balance drops below this amount.
          </p>
          <ThresholdForm current={(BigInt(w.lowBalanceThresholdPaise) / 100n).toString()} />
        </Card>
      )}

      {w.can.viewLedger && (
        <Card>
          <div className="flex items-center justify-between gap-3">
            <h2 className="font-semibold">Recent activity</h2>
            <Link
              className="text-sm font-semibold text-brand hover:underline"
              href="/app/billing/ledger"
            >
              View ledger
            </Link>
          </div>
          {w.recent.length === 0 ? (
            <p className="mt-3 text-sm text-muted-foreground">No activity yet.</p>
          ) : (
            <ul className="mt-3 divide-y divide-border text-sm">
              {w.recent.map((e) => (
                <li key={e.seq} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span>
                    <span className="text-muted-foreground">
                      {new Date(e.at).toLocaleString('en-IN')}
                    </span>{' '}
                    · {e.label}
                  </span>
                  <span className="font-medium tabular-nums">
                    {BigInt(e.availableDeltaPaise) > 0n ? '+' : ''}
                    {inr(e.availableDeltaPaise)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      <Card>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-semibold">Message prices</h2>
          {w.prices?.synthetic && <Badge tone="warning">Synthetic: dev/test only</Badge>}
        </div>
        {w.prices ? (
          <table className="mt-3 w-full text-sm">
            <caption className="sr-only">Price per message, excluding GST</caption>
            <thead>
              <tr className="text-left text-muted-foreground">
                <th scope="col" className="py-1 font-medium">
                  Message type
                </th>
                <th scope="col" className="py-1 font-medium">
                  Country
                </th>
                <th scope="col" className="py-1 text-right font-medium">
                  Price per message
                </th>
              </tr>
            </thead>
            <tbody>
              {w.prices.rows.map((p) => (
                <tr key={`${p.category}-${p.market}`} className="border-t border-border">
                  <td className="py-1.5">{CATEGORY[p.category] ?? p.category}</td>
                  <td className="py-1.5">{p.market === 'OTHER' ? 'Other countries' : p.market}</td>
                  <td className="py-1.5 text-right tabular-nums">{inr(p.pricePaise)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="mt-2 text-sm text-muted-foreground">
            Message prices are not configured yet, so messages cannot be sent.
          </p>
        )}
      </Card>
    </div>
  );
}

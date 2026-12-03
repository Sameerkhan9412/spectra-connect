import { decide, listPayments, runWithContext } from '@spectra/core';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Alert, Badge, Card } from '@/components/ui';
import { inr } from '@/lib/money';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';
import { BillingTabs } from '../tabs';
import { RefundForm } from './refund-form';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Payments' };

const ORDER_STATUS: Record<
  string,
  { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' | 'info' }
> = {
  created: { label: 'Not paid', tone: 'neutral' },
  attempted: { label: 'Payment attempted', tone: 'warning' },
  paid: { label: 'Paid, crediting', tone: 'info' },
  credited: { label: 'Completed', tone: 'success' },
  expired: { label: 'Expired', tone: 'neutral' },
  failed: { label: 'Failed', tone: 'danger' },
};
const REFUND_STATUS: Record<string, string> = {
  requested: 'Waiting for review',
  approved: 'Approved, processing',
  submitted: 'Processing',
  processed: 'Refunded',
  failed: 'Failed (amount returned to wallet)',
  rejected: 'Rejected',
  external: 'Refunded outside the platform',
};

/** BILL-026 payment history, receipts; BILL-019 refund requests (owner / billing manager). */
export default async function PaymentsPage({
  searchParams,
}: {
  searchParams: Promise<{ refund?: string }>;
}) {
  const sp = await searchParams;
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  const role = r.ctx.tenant!.role;
  if (decide(role, 'wallet.view_ledger').kind === 'deny') redirect('/app/billing');
  const rt = await getRuntime();
  const data = await runWithContext(r.ctx, () => listPayments(rt.billing));
  const can = {
    viewLedger: true,
    viewSubscription: decide(role, 'subscription.view').kind === 'allow',
  };
  const canRefund = decide(role, 'wallet.request_refund').kind === 'allow';

  return (
    <div className="max-w-4xl space-y-6">
      <h1 className="text-2xl font-bold">Payments</h1>
      <BillingTabs current="/app/billing/payments" can={can} />
      {sp.refund === 'requested' && (
        <Alert tone="success">Refund requested. A platform administrator will review it.</Alert>
      )}
      {canRefund && BigInt(data.outstandingPaise) > 0n && (
        <Alert tone="warning">Refunds are not possible while an amount is owed.</Alert>
      )}
      {data.orders.length === 0 && (
        <Card>
          <p className="text-sm text-muted-foreground">No payments yet.</p>
        </Card>
      )}
      {data.orders.map((o) => {
        const st = ORDER_STATUS[o.status] ?? { label: o.status, tone: 'neutral' as const };
        return (
          <Card key={o.id} className="p-5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h2 className="font-semibold">
                  {o.purpose === 'recharge' ? 'Wallet recharge' : 'Subscription'} ·{' '}
                  {inr(o.totalPaise)}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {new Date(o.createdAt).toLocaleString('en-IN')} · credit {inr(o.creditPaise)} +
                  GST {inr(o.taxPaise)}
                </p>
              </div>
              <Badge tone={st.tone}>{st.label}</Badge>
            </div>
            {o.payments.map((p) => (
              <div key={p.id} className="mt-3 space-y-2 border-t border-border pt-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    Payment <span className="font-mono text-xs">{p.providerPaymentId}</span>
                    {p.method ? ` · ${p.method.toUpperCase()}` : ''} · {p.status.replace('_', ' ')}
                    {BigInt(p.refundedPaise) > 0n ? ` · refunded ${inr(p.refundedPaise)}` : ''}
                  </span>
                  {p.credited && (
                    <Link
                      href={`/app/billing/payments/${p.id}/receipt`}
                      className="font-semibold text-brand hover:underline"
                    >
                      Receipt
                    </Link>
                  )}
                </div>
                {canRefund && BigInt(p.refundableWalletPaise) > 0n && (
                  <RefundForm
                    paymentId={p.id}
                    maxRupees={(Number(p.refundableWalletPaise) / 100).toFixed(2)}
                  />
                )}
              </div>
            ))}
          </Card>
        );
      })}
      {data.refunds.length > 0 && (
        <Card>
          <h2 className="font-semibold">Refunds</h2>
          <ul className="mt-2 divide-y divide-border text-sm">
            {data.refunds.map((f) => (
              <li key={f.id} className="flex flex-wrap justify-between gap-2 py-2">
                <span>
                  {new Date(f.createdAt).toLocaleString('en-IN')} · {inr(f.walletPaise)} from wallet
                  + GST {inr(f.taxPaise)}
                </span>
                <span className="font-medium">{REFUND_STATUS[f.status] ?? f.status}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

import { getReceipt, runWithContext } from '@spectra/core';
import { AppError } from '@spectra/shared-types';
import { notFound, redirect } from 'next/navigation';
import { Card } from '@/components/ui';
import { inr, pct } from '@/lib/money';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Payment receipt' };

/** BILL-026: non-tax payment receipt (R1). Tax invoices need INV-001 and legal review first. */
export default async function ReceiptPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  const rt = await getRuntime();
  let rc: Awaited<ReturnType<typeof getReceipt>>;
  try {
    rc = await runWithContext(r.ctx, () => getReceipt(rt.billing, id));
  } catch (err) {
    if (err instanceof AppError && (err.code === 'NOT_FOUND' || err.code === 'FORBIDDEN'))
      notFound();
    throw err;
  }
  return (
    <div className="max-w-xl space-y-4">
      <Card>
        <h1 className="text-xl font-bold">Payment receipt</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          This is a payment receipt, not a tax invoice.
          {rc.testMode ? ' Test mode: no real money was charged.' : ''}
        </p>
        <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
          <dt className="text-muted-foreground">Receipt</dt>
          <dd className="font-mono">{rc.receiptNumber}</dd>
          <dt className="text-muted-foreground">Paid by</dt>
          <dd>{rc.organizationName}</dd>
          <dt className="text-muted-foreground">Date</dt>
          <dd>{new Date(rc.paidAt).toLocaleString('en-IN')}</dd>
          <dt className="text-muted-foreground">For</dt>
          <dd>{rc.purpose === 'recharge' ? 'Message credits' : 'Subscription (1 month)'}</dd>
          <dt className="text-muted-foreground">Payment ID</dt>
          <dd className="font-mono">{rc.providerPaymentId}</dd>
          <dt className="text-muted-foreground">Amount</dt>
          <dd className="tabular-nums">{inr(rc.creditPaise)}</dd>
          <dt className="text-muted-foreground">GST ({pct(rc.taxRateBps)})</dt>
          <dd className="tabular-nums">{inr(rc.taxPaise)}</dd>
          <dt className="font-semibold">Total paid</dt>
          <dd className="font-semibold tabular-nums">{inr(rc.totalPaise)}</dd>
        </dl>
      </Card>
    </div>
  );
}

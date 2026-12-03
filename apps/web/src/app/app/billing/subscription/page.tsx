import { decide, getSubscription, runWithContext } from '@spectra/core';
import { redirect } from 'next/navigation';
import { Alert, Badge, Card } from '@/components/ui';
import { inr } from '@/lib/money';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';
import { BillingTabs } from '../tabs';
import { CancelSubscription, PaySubscription } from './subscription-client';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Subscription' };

const STATUS: Record<
  string,
  { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' }
> = {
  pending_payment: { label: 'Waiting for first payment', tone: 'warning' },
  active: { label: 'Active', tone: 'success' },
  past_due: { label: 'Payment due', tone: 'warning' },
  suspended: { label: 'Suspended', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};
const day = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleDateString('en-IN', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      })
    : '—';

/** UX 5.9 subscription (BILL-002/003, SM-004, ADR-009). */
export default async function SubscriptionPage() {
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  const role = r.ctx.tenant!.role;
  if (decide(role, 'subscription.view').kind === 'deny') redirect('/app/billing');
  const rt = await getRuntime();
  const s = await runWithContext(r.ctx, () => getSubscription(rt.billing));
  const st = STATUS[s.status] ?? { label: s.status, tone: 'neutral' as const };
  const canPay = decide(role, 'subscription.pay').kind === 'allow';
  const canCancel = decide(role, 'subscription.cancel').kind === 'allow';
  const can = {
    viewLedger: decide(role, 'wallet.view_ledger').kind === 'allow',
    viewSubscription: true,
  };

  return (
    <div className="max-w-2xl space-y-6">
      <h1 className="text-2xl font-bold">Subscription</h1>
      <BillingTabs current="/app/billing/subscription" can={can} />
      {s.status === 'past_due' && (
        <Alert tone="warning">
          Payment is due. Sending continues until {day(s.graceEndsAt)}, then the subscription is
          suspended.
        </Alert>
      )}
      {s.status === 'suspended' && (
        <Alert tone="danger">
          The subscription is suspended, so messages cannot be sent. Pay to reactivate.
        </Alert>
      )}
      <Card>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="text-lg font-semibold">{s.planName} plan</h2>
            <p className="text-sm text-muted-foreground">
              {inr(s.pricePaise)} per month, excluding GST
              {s.planProvisional ? ' (provisional price)' : ''}
            </p>
          </div>
          <Badge tone={st.tone}>{st.label}</Badge>
        </div>
        <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
          <div className="rounded-lg bg-surface-muted p-3">
            <dt className="text-xs text-muted-foreground">Current period</dt>
            <dd className="mt-1 font-medium">
              {day(s.currentPeriodStart)} – {day(s.currentPeriodEnd)}
            </dd>
          </div>
          <div className="rounded-lg bg-surface-muted p-3">
            <dt className="text-xs text-muted-foreground">
              {s.cancelAtPeriodEnd ? 'Ends on' : 'Next renewal'}
            </dt>
            <dd className="mt-1 font-medium">{day(s.currentPeriodEnd)}</dd>
          </div>
        </dl>
        <p className="mt-3 text-xs text-muted-foreground">
          The subscription is paid separately from message credits; credits are never used for it.
        </p>
      </Card>
      {canPay && s.status !== 'cancelled' && !s.cancelAtPeriodEnd && (
        <Card>
          <h2 className="font-semibold">
            {s.status === 'active' ? 'Pay the next period' : 'Pay now'}
          </h2>
          <PaySubscription brandName={rt.config.BRAND_NAME} />
        </Card>
      )}
      {canCancel && s.status !== 'cancelled' && !s.cancelAtPeriodEnd && (
        <Card>
          <h2 className="font-semibold">Cancel subscription</h2>
          <CancelSubscription />
        </Card>
      )}
      {s.cancelAtPeriodEnd && s.status !== 'cancelled' && (
        <Alert tone="info">The subscription ends on {day(s.currentPeriodEnd)}.</Alert>
      )}
    </div>
  );
}

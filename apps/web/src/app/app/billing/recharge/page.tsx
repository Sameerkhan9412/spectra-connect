import { decide, getWalletSummary, runWithContext } from '@spectra/core';
import { redirect } from 'next/navigation';
import { Alert, Card } from '@/components/ui';
import { inr } from '@/lib/money';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';
import { BillingTabs } from '../tabs';
import { RechargeForm } from './recharge-form';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Recharge' };

/** UX 5.9 / W7: recharge with GST shown separately (BR-013, BR-023). Owner and billing manager. */
export default async function RechargePage() {
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  if (decide(r.ctx.tenant!.role, 'wallet.recharge').kind === 'deny') redirect('/app/billing');
  const rt = await getRuntime();
  const w = await runWithContext(r.ctx, () => getWalletSummary(rt.billing));
  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Recharge</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Add message credits. Available now: {inr(w.availablePaise)}.
        </p>
      </div>
      <BillingTabs current="/app/billing" can={w.can} />
      {w.paymentsTestMode && (
        <Alert tone="info">Test mode: payments are simulated. No real money is charged.</Alert>
      )}
      <Card>
        <RechargeForm
          minRupees={(BigInt(w.limits.rechargeMinPaise) / 100n).toString()}
          maxRupees={(BigInt(w.limits.rechargeMaxPaise) / 100n).toString()}
          gstRateBps={w.limits.gstRateBps}
          brandName={rt.config.BRAND_NAME}
        />
      </Card>
      <p className="text-xs text-muted-foreground">
        Credits are for messages on this platform only. They cannot be transferred and do not
        expire. Refunds of unused credit follow the refund policy.
      </p>
    </div>
  );
}

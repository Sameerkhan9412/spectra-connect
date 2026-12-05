'use client';

import type { OrderView } from '@spectra/core';
import { useEffect, useRef, useState } from 'react';
import { Alert, Button } from '@/components/ui';
import { inr } from '@/lib/money';
import {
  confirmCheckoutAction,
  mockCheckoutAction,
  orderStatusAction,
  type StartedPayment,
} from '@/server/billing-actions';

type Phase = 'ready' | 'paying' | 'confirming' | 'slow' | 'credited' | 'failed' | 'error';

interface RazorpayResponse {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
}
interface RazorpayInstance {
  open(): void;
}
declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => RazorpayInstance;
  }
}

function loadRazorpay(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('checkout script failed to load'));
    document.body.appendChild(s);
  });
}

/**
 * Pays one order and follows it until the credit is confirmed (UX 5.9, BILL-011, FS-03). Never
 * shows success before the server says `credited`. Mock mode shows a simulated checkout.
 */
export function CheckoutFlow({
  started,
  purpose,
  brandName,
}: {
  started: StartedPayment;
  purpose: 'recharge' | 'subscription';
  brandName: string;
}) {
  const [phase, setPhase] = useState<Phase>(
    started.order.status === 'credited' ? 'credited' : 'ready',
  );
  const [order, setOrder] = useState<OrderView>(started.order);
  const [message, setMessage] = useState<string | null>(null);
  const polling = useRef(false);
  const total = inr(order.totalPaise);

  useEffect(() => () => void (polling.current = false), []);

  async function follow() {
    if (polling.current) return;
    polling.current = true;
    const startedAt = Date.now();
    setPhase('confirming');
    while (polling.current) {
      const r = await orderStatusAction(order.id);
      if (r.ok) {
        setOrder(r.value);
        if (r.value.status === 'credited') {
          setPhase('credited');
          break;
        }
      }
      if (Date.now() - startedAt > 20_000) setPhase('slow');
      if (Date.now() - startedAt > 10 * 60_000) break;
      await new Promise((res) => setTimeout(res, 1500));
    }
    polling.current = false;
  }

  async function payMock(outcome: 'success' | 'success_silent' | 'failure') {
    setPhase('paying');
    const r = await mockCheckoutAction(order.id, outcome);
    if (!r.ok) {
      setMessage(r.message);
      setPhase('error');
      return;
    }
    if (r.value.status === 'failed') {
      setPhase('failed');
      return;
    }
    void follow();
  }

  async function payRazorpay() {
    const c = started.checkout;
    if (c?.kind !== 'razorpay') return;
    setPhase('paying');
    try {
      await loadRazorpay();
    } catch {
      setMessage('The payment window could not be opened. Check your connection and try again.');
      setPhase('error');
      return;
    }
    const rzp = new window.Razorpay!({
      key: c.keyId,
      order_id: c.providerOrderId,
      amount: c.amountPaise,
      currency: c.currency,
      name: brandName,
      description: purpose === 'recharge' ? 'Wallet recharge' : 'Subscription',
      handler: (resp: RazorpayResponse) => {
        void confirmCheckoutAction(
          order.id,
          resp.razorpay_payment_id,
          resp.razorpay_signature,
        ).then(() => follow());
      },
      modal: { ondismiss: () => setPhase('ready') },
    });
    rzp.open();
  }

  return (
    <div className="space-y-4">
      <dl className="grid grid-cols-[1fr_auto] gap-y-1 text-sm">
        <dt>{purpose === 'recharge' ? 'Credit' : 'Subscription (1 month)'}</dt>
        <dd className="text-right tabular-nums">{inr(order.creditAmountPaise)}</dd>
        <dt>GST ({order.taxRateBps / 100}%, provisional — pending tax review)</dt>
        <dd className="text-right tabular-nums">{inr(order.taxAmountPaise)}</dd>
        <dt className="font-semibold">Total payable</dt>
        <dd className="text-right font-semibold tabular-nums" data-testid="total-payable">
          {total}
        </dd>
      </dl>

      {phase === 'credited' ? (
        <Alert tone="success">
          {purpose === 'recharge'
            ? `${inr(order.creditAmountPaise)} credited to your wallet.`
            : 'Payment received. Your subscription is active.'}
        </Alert>
      ) : phase === 'confirming' ? (
        <Alert tone="info">
          {purpose === 'recharge'
            ? 'Payment received — crediting your wallet…'
            : 'Payment received — activating…'}
        </Alert>
      ) : phase === 'slow' ? (
        <Alert tone="warning">
          We&apos;re confirming your payment. This can take a few minutes; you don&apos;t need to
          pay again.
        </Alert>
      ) : phase === 'failed' ? (
        <Alert tone="danger">The payment failed. No money was taken. You can try again.</Alert>
      ) : phase === 'error' ? (
        <Alert tone="danger">{message}</Alert>
      ) : null}

      {(phase === 'ready' || phase === 'failed' || phase === 'error' || phase === 'paying') &&
        (started.checkout?.kind === 'mock' ? (
          <section
            aria-labelledby="mock-checkout"
            className="space-y-3 rounded-xl border border-dashed border-border p-4"
          >
            <h3 id="mock-checkout" className="font-semibold">
              Test payment (simulated)
            </h3>
            <p className="text-sm text-muted-foreground">
              No real payment provider is connected. Choose what the simulated payment should do.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button disabled={phase === 'paying'} onClick={() => void payMock('success')}>
                Pay {total}
              </Button>
              <Button
                variant="secondary"
                disabled={phase === 'paying'}
                onClick={() => void payMock('success_silent')}
              >
                Pay, confirmation delayed
              </Button>
              <Button
                variant="secondary"
                disabled={phase === 'paying'}
                onClick={() => void payMock('failure')}
              >
                Payment fails
              </Button>
            </div>
          </section>
        ) : started.checkout?.kind === 'razorpay' ? (
          <div className="space-y-2">
            <Button disabled={phase === 'paying'} onClick={() => void payRazorpay()}>
              Pay {total}
            </Button>
            <p className="text-xs text-muted-foreground">
              Opens Razorpay Checkout{started.checkout.testMode ? ' · Test mode' : ''}
            </p>
          </div>
        ) : null)}
    </div>
  );
}

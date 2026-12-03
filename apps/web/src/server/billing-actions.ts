'use server';

import {
  cancelSubscription,
  confirmCheckout,
  createRechargeOrder,
  createSubscriptionOrder,
  getPaymentOrder,
  previewRefund,
  requestRefund,
  runWithContext,
  setLowBalanceThreshold,
  simulateMockCheckout,
  type OrderView,
} from '@spectra/core';
import type { CheckoutConfig, MockCheckoutOutcome } from '@spectra/payments';
import { AppError } from '@spectra/shared-types';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import type { ActionResult } from './actions';
import { getRuntime } from './runtime';
import { getRequestContext } from './session';

/** Billing server actions (BILL-011/017/019, SM-004). All checks happen in @spectra/core. */

async function ready() {
  const r = await getRequestContext();
  if (r.kind !== 'ready') throw new AppError('UNAUTHENTICATED', 'Please sign in again');
  return { r, rt: await getRuntime() };
}

type Result<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

async function attempt<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    if (err instanceof AppError && err.code !== 'INTERNAL')
      return { ok: false, code: err.code, message: err.message };
    (await getRuntime()).log.error({ err }, 'billing action failed');
    return { ok: false, code: 'INTERNAL', message: 'Something went wrong. Please try again.' };
  }
}

const field = (fd: FormData, k: string) => {
  const v = fd.get(k);
  return typeof v === 'string' ? v.trim() : '';
};

/** "1,500.50" rupees → "150050" paise; anything else → null (no floating point). */
function rupeesToPaise(input: unknown): string | null {
  if (typeof input !== 'string') return null; // actions can be called with arbitrary arguments
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(input.replace(/[,\s₹]/g, ''));
  if (!m) return null;
  return (BigInt(m[1]!) * 100n + BigInt((m[2] ?? '').padEnd(2, '0') || '0')).toString();
}

export interface StartedPayment {
  order: OrderView;
  checkout: CheckoutConfig | null;
}

export async function startRechargeAction(
  amountRupees: string,
  clientRequestKey: string,
): Promise<Result<StartedPayment>> {
  return attempt(async () => {
    const { r, rt } = await ready();
    const paise = rupeesToPaise(amountRupees);
    if (!paise)
      throw new AppError(
        'VALIDATION_FAILED',
        'Enter an amount in rupees, for example 500 or 1500.50',
      );
    return runWithContext(r.ctx, () =>
      createRechargeOrder(rt.billing, { creditAmountPaise: paise, clientRequestKey }),
    );
  });
}

export async function startSubscriptionPaymentAction(
  clientRequestKey: string,
): Promise<Result<StartedPayment>> {
  return attempt(async () => {
    const { r, rt } = await ready();
    return runWithContext(r.ctx, () => createSubscriptionOrder(rt.billing, { clientRequestKey }));
  });
}

export async function orderStatusAction(orderId: string): Promise<Result<OrderView>> {
  return attempt(async () => {
    const { r, rt } = await ready();
    return runWithContext(r.ctx, () => getPaymentOrder(rt.billing, orderId));
  });
}

export async function mockCheckoutAction(
  orderId: string,
  outcome: MockCheckoutOutcome,
): Promise<Result<{ status: string }>> {
  return attempt(async () => {
    const { r, rt } = await ready();
    const res = await runWithContext(r.ctx, () =>
      simulateMockCheckout(rt.billing, { orderId, outcome }),
    );
    return { status: res.status };
  });
}

/** Razorpay Checkout success handler: a hint; the server verifies with the provider API. */
export async function confirmCheckoutAction(
  orderId: string,
  providerPaymentId: string,
  signature: string,
): Promise<Result<OrderView>> {
  return attempt(async () => {
    const { r, rt } = await ready();
    return runWithContext(r.ctx, () =>
      confirmCheckout(rt.billing, { orderId, providerPaymentId, signature }),
    );
  });
}

export async function setThresholdAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  const res = await attempt(async () => {
    const { r, rt } = await ready();
    const paise = rupeesToPaise(field(fd, 'threshold'));
    if (!paise) throw new AppError('VALIDATION_FAILED', 'Enter an amount in rupees');
    await runWithContext(r.ctx, () =>
      setLowBalanceThreshold(rt.billing, { thresholdPaise: paise }),
    );
    revalidatePath('/app/billing');
  });
  return res.ok ? { ok: true, message: 'Alert threshold saved.' } : res;
}

export async function cancelSubscriptionAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  const res = await attempt(async () => {
    const { r, rt } = await ready();
    if (field(fd, 'confirm') !== 'CANCEL')
      throw new AppError('VALIDATION_FAILED', 'Type CANCEL to confirm');
    const out = await runWithContext(r.ctx, () => cancelSubscription(rt.billing));
    revalidatePath('/app/billing/subscription');
    return out;
  });
  if (!res.ok) return res;
  return {
    ok: true,
    message:
      res.value.effective === 'now'
        ? 'Subscription cancelled.'
        : 'Subscription will end at the end of the current period.',
  };
}

export async function previewRefundAction(paymentId: string, amountRupees: string) {
  return attempt(async () => {
    const { r, rt } = await ready();
    const paise = rupeesToPaise(amountRupees);
    if (!paise) throw new AppError('VALIDATION_FAILED', 'Enter an amount in rupees');
    return runWithContext(r.ctx, () => previewRefund(rt.billing, paymentId, paise));
  });
}

export async function requestRefundAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  const res = await attempt(async () => {
    const { r, rt } = await ready();
    const paise = rupeesToPaise(field(fd, 'amount'));
    if (!paise) throw new AppError('VALIDATION_FAILED', 'Enter an amount in rupees');
    const out = await runWithContext(r.ctx, () =>
      requestRefund(rt.billing, {
        paymentId: field(fd, 'paymentId'),
        amountPaise: paise,
        reason: field(fd, 'reason'),
      }),
    );
    revalidatePath('/app/billing/payments');
    return out;
  });
  // The form disappears once a refund is open, so the confirmation is shown by the page.
  if (res.ok) redirect('/app/billing/payments?refund=requested');
  return res;
}

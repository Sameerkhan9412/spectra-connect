import { describe, expect, it } from 'vitest';
import { loadCheckEnv } from '../../../scripts/load-local-env.mjs';
import { RazorpayProvider } from './razorpay';
import { PaymentsProviderError } from './types';

/**
 * 6d: the adapter against the real Razorpay **test mode** API (D-076). Runs only through
 * `pnpm --filter @spectra/payments test:razorpay` (SPECTRA_RAZORPAY_TESTMODE=1) with test keys
 * in `.env.local`; skipped otherwise. Creates only test-mode orders of ₹1; no money moves.
 * Payment, capture and refund of a real test payment need the browser checkout (owner session).
 */
const enabled = process.env.SPECTRA_RAZORPAY_TESTMODE === '1';
if (enabled) loadCheckEnv('dev');
const keyId = process.env.RAZORPAY_KEY_ID ?? '';
const keySecret = process.env.RAZORPAY_KEY_SECRET ?? '';

describe.skipIf(!enabled)('Razorpay test mode API (6d, real requests)', () => {
  const rp = () => {
    if (!/^rzp_test_[A-Za-z0-9]+$/.test(keyId)) throw new Error('a rzp_test_ key is required');
    return new RazorpayProvider({ keyId, keySecret });
  };
  const notFound = async (p: Promise<unknown>) => {
    const err = await p.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(PaymentsProviderError);
    expect((err as PaymentsProviderError).retryable).toBe(false);
    expect((err as PaymentsProviderError).status).toBe(400);
  };

  it('authenticates read-only', async () => {
    expect(await rp().ping()).toEqual({ ok: true });
  });

  it('creates an order in integer paise, reads it back, and it has no payments yet', async () => {
    const receipt = `6d-check-${Date.now()}`;
    const { providerOrderId } = await rp().createOrder({
      amountPaise: 100n,
      receipt,
      notes: { purpose: 'spectra-6d-adapter-check' },
    });
    expect(providerOrderId).toMatch(/^order_/);
    const o = await rp().fetchOrder(providerOrderId);
    expect(o).toMatchObject({
      providerOrderId,
      amountPaise: 100n,
      amountPaidPaise: 0n,
      currency: 'INR',
      receipt,
      status: 'created',
    });
    expect(await rp().fetchOrderPayments(providerOrderId)).toEqual([]);
    const cfg = rp().checkoutConfig(providerOrderId, 100n);
    expect(cfg).toMatchObject({
      kind: 'razorpay',
      providerOrderId,
      amountPaise: '100',
      testMode: true,
    });
  });

  it('unknown payments: fetch, capture and refund fail as non-retryable 400s', async () => {
    await notFound(rp().fetchPayment('pay_ZZZZZZZZZZZZZZ'));
    await notFound(rp().capturePayment('pay_ZZZZZZZZZZZZZZ', 100n));
    await notFound(
      rp().createRefund({
        providerPaymentId: 'pay_ZZZZZZZZZZZZZZ',
        amountPaise: 100n,
        refundRef: '000000000000000000000000',
      }),
    );
  });

  it('a wrong secret is refused (401) without retry', async () => {
    const bad = new RazorpayProvider({ keyId, keySecret: 'not-the-secret-0000' });
    const err = await bad.ping().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(PaymentsProviderError);
    expect((err as PaymentsProviderError).status).toBe(401);
    expect((err as PaymentsProviderError).retryable).toBe(false);
  });
});

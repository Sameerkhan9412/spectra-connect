import { describe, expect, it } from 'vitest';
import { memoryMockPaymentStore, MockPaymentsProvider, type MockEmittedEvent } from './mock';
import { RazorpayProvider } from './razorpay';
import {
  parseRazorpayWebhook,
  razorpayEventBody,
  signCheckout,
  signRazorpayBody,
  validEventId,
  verifyCheckoutSignature,
  verifyRazorpayWebhookSignature,
} from './razorpay-webhook';
import { PaymentsProviderError } from './types';

const SECRET = 'whsec_test_0123456789abcdef';

describe('Razorpay signatures (P2, P3)', () => {
  it('webhook: HMAC-SHA256 of the raw body, constant-time compare', () => {
    const body = Buffer.from('{"event":"payment.captured"}');
    const sig = signRazorpayBody(body, SECRET);
    expect(verifyRazorpayWebhookSignature(body, sig, SECRET)).toBe(true);
    expect(verifyRazorpayWebhookSignature(Buffer.from(`${body.toString()} `), sig, SECRET)).toBe(
      false,
    );
    expect(verifyRazorpayWebhookSignature(body, sig, 'other-secret')).toBe(false);
    expect(verifyRazorpayWebhookSignature(body, null, SECRET)).toBe(false);
    expect(verifyRazorpayWebhookSignature(body, 'zz', SECRET)).toBe(false);
    expect(verifyRazorpayWebhookSignature(body, sig, '')).toBe(false);
  });

  it('checkout: HMAC of "order_id|payment_id" with the key secret', () => {
    const sig = signCheckout('order_A1', 'pay_B2', 'key_secret');
    expect(verifyCheckoutSignature('order_A1', 'pay_B2', sig, 'key_secret')).toBe(true);
    expect(verifyCheckoutSignature('order_OTHER', 'pay_B2', sig, 'key_secret')).toBe(false);
  });

  it('event IDs are validated before use as dedup keys', () => {
    expect(validEventId('evt_ABC123xyz')).toBe('evt_ABC123xyz');
    expect(validEventId('a b')).toBeNull();
    expect(validEventId('x'.repeat(101))).toBeNull();
    expect(validEventId(undefined)).toBeNull();
  });
});

describe('webhook parsing', () => {
  const pay = {
    id: 'pay_1',
    amount: 59000,
    currency: 'INR',
    status: 'captured',
    order_id: 'order_1',
    method: 'upi',
  };
  it('normalizes payment, refund and dispute events with bigint amounts', () => {
    const p = parseRazorpayWebhook(
      razorpayEventBody('payment.captured', { payment: pay }, 1),
      'evt_000001',
    );
    expect(p).toMatchObject({
      kind: 'payment',
      payment: { amountPaise: 59000n, providerOrderId: 'order_1' },
    });
    const r = parseRazorpayWebhook(
      razorpayEventBody(
        'refund.processed',
        {
          refund: {
            id: 'rfnd_1',
            payment_id: 'pay_1',
            amount: 100,
            status: 'processed',
            notes: { refund_ref: 'R1' },
          },
        },
        1,
      ),
      'evt_000002',
    );
    expect(r).toMatchObject({ kind: 'refund', refund: { refundRef: 'R1', amountPaise: 100n } });
    const d = parseRazorpayWebhook(
      razorpayEventBody(
        'payment.dispute.created',
        { dispute: { id: 'disp_1', payment_id: 'pay_1', amount: 500 } },
        1,
      ),
      'evt_000003',
    );
    expect(d).toMatchObject({ kind: 'dispute', dispute: { amountPaise: 500n } });
  });

  it('keeps unknown events and rejects malformed known ones', () => {
    expect(parseRazorpayWebhook('{"event":"invoice.paid","payload":{}}', 'evt_000004').kind).toBe(
      'unknown',
    );
    expect(() =>
      parseRazorpayWebhook(
        razorpayEventBody('payment.captured', { payment: { ...pay, amount: 1.5 } }, 1),
        'evt_5',
      ),
    ).toThrow();
    expect(() => parseRazorpayWebhook('not json', 'evt_000006')).toThrow();
  });
});

describe('Razorpay adapter (no network: fake fetch)', () => {
  it('refuses live keys in test mode and test keys in live mode', () => {
    expect(() => new RazorpayProvider({ keyId: 'rzp_live_abc', keySecret: 's' })).toThrow(
      /test key/,
    );
    expect(
      () => new RazorpayProvider({ keyId: 'rzp_test_abc', keySecret: 's', live: true }),
    ).toThrow(/live key/);
  });

  it('creates orders with integer paise and classifies errors', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    let status = 200;
    const fake = ((url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify({ id: 'order_T1' }), { status }));
    }) as unknown as typeof fetch;
    const rp = new RazorpayProvider({ keyId: 'rzp_test_abc', keySecret: 'sec', fetch: fake });
    expect(await rp.createOrder({ amountPaise: 59000n, receipt: 'r1', notes: {} })).toEqual({
      providerOrderId: 'order_T1',
    });
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({
      amount: 59000,
      currency: 'INR',
    });
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toMatch(/^Basic /);
    status = 503;
    await expect(
      rp.createOrder({ amountPaise: 1n, receipt: 'r', notes: {} }),
    ).rejects.toMatchObject({
      retryable: true,
    });
    status = 400;
    await expect(
      rp.createOrder({ amountPaise: 1n, receipt: 'r', notes: {} }),
    ).rejects.toMatchObject({
      retryable: false,
    });
    expect(rp.checkoutConfig('order_T1', 59000n)).toEqual({
      kind: 'razorpay',
      keyId: 'rzp_test_abc',
      providerOrderId: 'order_T1',
      amountPaise: '59000',
      currency: 'INR',
      testMode: true, // 6d-S04
    });
  });

  it('6d: refunds send our refund ID as X-Refund-Idempotency; 409 (in progress) is retryable', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    let status = 200;
    const fake = ((url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 'rfnd_T1',
            entity: 'refund',
            payment_id: 'pay_T1',
            amount: 500,
            currency: 'INR',
            status: 'pending',
          }),
          { status },
        ),
      );
    }) as unknown as typeof fetch;
    const rp = new RazorpayProvider({ keyId: 'rzp_test_abc', keySecret: 'sec', fetch: fake });
    const ref = '6750f0c2a1b2c3d4e5f60718';
    expect(
      await rp.createRefund({ providerPaymentId: 'pay_T1', amountPaise: 500n, refundRef: ref }),
    ).toMatchObject({ providerRefundId: 'rfnd_T1', amountPaise: 500n, status: 'pending' });
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h['X-Refund-Idempotency']).toBe(ref);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      amount: 500,
      speed: 'normal',
      receipt: ref,
      notes: { refund_ref: ref },
    });
    status = 409;
    await expect(
      rp.createRefund({ providerPaymentId: 'pay_T1', amountPaise: 500n, refundRef: ref }),
    ).rejects.toMatchObject({ retryable: true });
    await expect(
      rp.createRefund({ providerPaymentId: 'pay_T1', amountPaise: 500n, refundRef: 'short' }),
    ).rejects.toMatchObject({ retryable: false });
    expect(calls).toHaveLength(2); // the invalid key never reached the provider
  });
});

describe('mock provider scenarios', () => {
  const setup = () => {
    const events: MockEmittedEvent[] = [];
    const mock = new MockPaymentsProvider(
      memoryMockPaymentStore(),
      (e) => (events.push(e), Promise.resolve()),
    );
    return { mock, events };
  };

  it('success emits captured + order.paid; silent emits nothing; failure emits payment.failed', async () => {
    const { mock, events } = setup();
    const { providerOrderId } = await mock.createOrder({ amountPaise: 59000n });
    const pay = await mock.simulateCheckout(providerOrderId, 'success');
    expect(pay.status).toBe('captured');
    expect(events.map((e) => (JSON.parse(e.body) as { event: string }).event)).toEqual([
      'payment.captured',
      'order.paid',
    ]);
    const o2 = await mock.createOrder({ amountPaise: 100n });
    await mock.simulateCheckout(o2.providerOrderId, 'success_silent');
    expect(events).toHaveLength(2);
    expect((await mock.fetchOrderPayments(o2.providerOrderId))[0]!.status).toBe('captured');
    const o3 = await mock.createOrder({ amountPaise: 100n });
    await mock.simulateCheckout(o3.providerOrderId, 'failure');
    expect((JSON.parse(events[2]!.body) as { event: string }).event).toBe('payment.failed');
  });

  it('refunds are idempotent on our reference, bounded, and fail on amounts ending in 13 paise', async () => {
    const { mock, events } = setup();
    const { providerOrderId } = await mock.createOrder({ amountPaise: 10_000n });
    const pay = await mock.simulateCheckout(providerOrderId, 'success');
    const a = await mock.createRefund({
      providerPaymentId: pay.providerPaymentId,
      amountPaise: 4_000n,
      refundRef: 'R1',
    });
    const again = await mock.createRefund({
      providerPaymentId: pay.providerPaymentId,
      amountPaise: 4_000n,
      refundRef: 'R1',
    });
    expect(again.providerRefundId).toBe(a.providerRefundId);
    await expect(
      mock.createRefund({
        providerPaymentId: pay.providerPaymentId,
        amountPaise: 7_000n,
        refundRef: 'R2',
      }),
    ).rejects.toBeInstanceOf(PaymentsProviderError);
    await mock.createRefund({
      providerPaymentId: pay.providerPaymentId,
      amountPaise: 113n,
      refundRef: 'R3',
    });
    const kinds = events.map((e) => (JSON.parse(e.body) as { event: string }).event);
    expect(kinds.slice(-2)).toEqual(['refund.processed', 'refund.failed']);
    expect((await mock.fetchPayment(pay.providerPaymentId)).amountRefundedPaise).toBe(4_000n);
  });
});

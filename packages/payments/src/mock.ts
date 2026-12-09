import { randomBytes } from 'node:crypto';
import { razorpayEventBody } from './razorpay-webhook';
import {
  PaymentsProviderError,
  type CheckoutConfig,
  type PaymentsProvider,
  type ProviderPayment,
  type ProviderRefund,
} from './types';

/**
 * Mock payments provider (default in development and test; never in production). It behaves
 * like the Razorpay adapter: orders, payments and refunds live in a store shared by the web app
 * and the worker, and provider events are emitted as Razorpay-shaped webhook bodies, which the
 * platform signs and feeds through the normal webhook path (so the real verification, dedup and
 * credit code runs).
 *
 * Scenarios (documented, deterministic):
 * - checkout outcome `success` → payment captured + `payment.captured` and `order.paid` events
 * - `success_silent` → payment captured but no webhook (exercises the API-fetch credit paths)
 * - `failure` → `payment.failed`
 * - a refund whose amount ends in 13 paise fails (`refund.failed`); others are processed
 */

export interface MockOrder {
  id: string;
  amountPaise: string;
  status: 'created' | 'attempted' | 'paid';
}
export interface MockPayment {
  id: string;
  orderId: string;
  amountPaise: string;
  status: 'authorized' | 'captured' | 'failed' | 'refunded';
  refundedPaise: string;
}
export interface MockRefund {
  id: string;
  paymentId: string;
  amountPaise: string;
  status: 'pending' | 'processed' | 'failed';
  ref: string;
}

export interface MockPaymentStore {
  getOrder(id: string): Promise<MockOrder | null>;
  saveOrder(o: MockOrder): Promise<void>;
  getPayment(id: string): Promise<MockPayment | null>;
  savePayment(p: MockPayment): Promise<void>;
  paymentsForOrder(orderId: string): Promise<MockPayment[]>;
  refundByRef(ref: string): Promise<MockRefund | null>;
  getRefund(id: string): Promise<MockRefund | null>;
  refundsForPayment(paymentId: string): Promise<MockRefund[]>;
  saveRefund(r: MockRefund): Promise<void>;
}

export function memoryMockPaymentStore(): MockPaymentStore {
  const orders = new Map<string, MockOrder>();
  const payments = new Map<string, MockPayment>();
  const refunds = new Map<string, MockRefund>();
  return {
    getOrder: (id) => Promise.resolve(orders.get(id) ?? null),
    saveOrder: (o) => (orders.set(o.id, { ...o }), Promise.resolve()),
    getPayment: (id) => Promise.resolve(payments.get(id) ?? null),
    savePayment: (p) => (payments.set(p.id, { ...p }), Promise.resolve()),
    paymentsForOrder: (orderId) =>
      Promise.resolve([...payments.values()].filter((p) => p.orderId === orderId)),
    refundByRef: (ref) => Promise.resolve([...refunds.values()].find((r) => r.ref === ref) ?? null),
    getRefund: (id) => Promise.resolve(refunds.get(id) ?? null),
    refundsForPayment: (paymentId) =>
      Promise.resolve([...refunds.values()].filter((r) => r.paymentId === paymentId)),
    saveRefund: (r) => (refunds.set(r.id, { ...r }), Promise.resolve()),
  };
}

export type MockCheckoutOutcome = 'success' | 'success_silent' | 'failure';

/** A provider event to deliver: Razorpay-shaped body + event ID (signed by the receiver's secret). */
export interface MockEmittedEvent {
  eventId: string;
  body: string;
}

const rid = (prefix: string) => `${prefix}${randomBytes(7).toString('hex')}`;

function view(p: MockPayment): ProviderPayment {
  return {
    providerPaymentId: p.id,
    providerOrderId: p.orderId,
    amountPaise: BigInt(p.amountPaise),
    currency: 'INR',
    status: p.status,
    method: 'upi',
    amountRefundedPaise: BigInt(p.refundedPaise),
  };
}

function paymentEntity(p: MockPayment) {
  return {
    id: p.id,
    entity: 'payment',
    amount: Number(p.amountPaise),
    currency: 'INR',
    status: p.status,
    order_id: p.orderId,
    method: 'upi',
    amount_refunded: Number(p.refundedPaise),
  };
}

export class MockPaymentsProvider implements PaymentsProvider {
  readonly name = 'mock' as const;
  readonly testMode = true;

  constructor(
    private readonly store: MockPaymentStore,
    /** Called with every event the "provider" sends (the platform queues delivery). */
    private readonly emit: (ev: MockEmittedEvent) => Promise<void>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async send(event: string, entities: Record<string, Record<string, unknown>>) {
    const body = razorpayEventBody(event, entities, Math.floor(this.now().getTime() / 1000));
    await this.emit({ eventId: rid('evt_mock'), body });
  }

  async createOrder(input: { amountPaise: bigint }) {
    if (input.amountPaise <= 0n)
      throw new PaymentsProviderError('order amount out of range', false);
    const id = rid('order_mock');
    await this.store.saveOrder({
      id,
      amountPaise: input.amountPaise.toString(),
      status: 'created',
    });
    return { providerOrderId: id };
  }

  /** Simulated checkout (mock only): the user "pays" the order. */
  async simulateCheckout(
    providerOrderId: string,
    outcome: MockCheckoutOutcome,
  ): Promise<ProviderPayment> {
    const order = await this.store.getOrder(providerOrderId);
    if (!order) throw new PaymentsProviderError('order not found', false, 404);
    const p: MockPayment = {
      id: rid('pay_mock'),
      orderId: order.id,
      amountPaise: order.amountPaise,
      status: outcome === 'failure' ? 'failed' : 'captured',
      refundedPaise: '0',
    };
    await this.store.savePayment(p);
    await this.store.saveOrder({ ...order, status: outcome === 'failure' ? 'attempted' : 'paid' });
    if (outcome === 'success') {
      await this.send('payment.captured', { payment: paymentEntity(p) });
      await this.send('order.paid', {
        payment: paymentEntity(p),
        order: { id: order.id, entity: 'order', amount: Number(order.amountPaise), status: 'paid' },
      });
    } else if (outcome === 'failure') {
      await this.send('payment.failed', { payment: paymentEntity(p) });
    }
    return view(p);
  }

  /** Simulated dispute lifecycle (tests). */
  async simulateDispute(
    providerPaymentId: string,
    amountPaise: bigint,
    event: 'payment.dispute.created' | 'payment.dispute.won' | 'payment.dispute.lost',
    disputeId: string,
  ) {
    await this.send(event, {
      payment: paymentEntity((await this.store.getPayment(providerPaymentId))!),
      dispute: {
        id: disputeId,
        entity: 'dispute',
        payment_id: providerPaymentId,
        amount: Number(amountPaise),
      },
    });
  }

  async fetchOrderPayments(providerOrderId: string) {
    return (await this.store.paymentsForOrder(providerOrderId)).map(view);
  }

  async fetchPayment(providerPaymentId: string) {
    const p = await this.store.getPayment(providerPaymentId);
    if (!p) throw new PaymentsProviderError('payment not found', false, 404);
    return view(p);
  }

  async capturePayment(providerPaymentId: string, amountPaise: bigint) {
    const p = await this.store.getPayment(providerPaymentId);
    if (!p) throw new PaymentsProviderError('payment not found', false, 404);
    if (p.status === 'authorized' && BigInt(p.amountPaise) === amountPaise) {
      p.status = 'captured';
      await this.store.savePayment(p);
    }
    return view(p);
  }

  async createRefund(input: {
    providerPaymentId: string;
    amountPaise: bigint;
    refundRef: string;
  }): Promise<ProviderRefund> {
    const existing = await this.store.refundByRef(input.refundRef);
    const toView = (r: MockRefund): ProviderRefund => ({
      providerRefundId: r.id,
      providerPaymentId: r.paymentId,
      amountPaise: BigInt(r.amountPaise),
      status: r.status,
      refundRef: r.ref,
    });
    if (existing) return toView(existing); // idempotent on our reference
    const p = await this.store.getPayment(input.providerPaymentId);
    if (!p || (p.status !== 'captured' && p.status !== 'refunded')) {
      throw new PaymentsProviderError('payment not refundable', false, 400);
    }
    const remaining = BigInt(p.amountPaise) - BigInt(p.refundedPaise);
    if (input.amountPaise <= 0n || input.amountPaise > remaining) {
      throw new PaymentsProviderError('refund amount exceeds the refundable amount', false, 400);
    }
    const fails = input.amountPaise % 100n === 13n;
    const r: MockRefund = {
      id: rid('rfnd_mock'),
      paymentId: p.id,
      amountPaise: input.amountPaise.toString(),
      status: fails ? 'failed' : 'processed',
      ref: input.refundRef,
    };
    await this.store.saveRefund(r);
    if (!fails) {
      p.refundedPaise = (BigInt(p.refundedPaise) + input.amountPaise).toString();
      if (BigInt(p.refundedPaise) === BigInt(p.amountPaise)) p.status = 'refunded';
      await this.store.savePayment(p);
    }
    await this.send(fails ? 'refund.failed' : 'refund.processed', {
      refund: {
        id: r.id,
        entity: 'refund',
        payment_id: p.id,
        amount: Number(r.amountPaise),
        status: r.status,
        notes: { refund_ref: r.ref },
      },
      payment: paymentEntity(p),
    });
    return { ...toView(r), status: 'pending' };
  }

  async listRefunds(providerPaymentId: string) {
    const rows = await this.store.refundsForPayment(providerPaymentId);
    return {
      refunds: rows.map((r) => ({
        providerRefundId: r.id,
        providerPaymentId: r.paymentId,
        amountPaise: BigInt(r.amountPaise),
        status: r.status,
        refundRef: r.ref,
      })),
      unreadable: 0,
    };
  }

  async fetchRefund(providerPaymentId: string, providerRefundId: string): Promise<ProviderRefund> {
    const r = await this.store.getRefund(providerRefundId);
    if (!r || r.paymentId !== providerPaymentId) {
      throw new PaymentsProviderError('refund not found', false, 400);
    }
    return {
      providerRefundId: r.id,
      providerPaymentId: r.paymentId,
      amountPaise: BigInt(r.amountPaise),
      status: r.status,
      refundRef: r.ref,
    };
  }

  checkoutConfig(providerOrderId: string): CheckoutConfig {
    return { kind: 'mock', providerOrderId };
  }
}

/** True for the mock provider (structural: see `isPaymentsProviderError`). */
export function isMockPaymentsProvider(p: PaymentsProvider): p is MockPaymentsProvider {
  return (
    p.name === 'mock' &&
    typeof (p as { simulateCheckout?: unknown }).simulateCheckout === 'function' &&
    typeof (p as { simulateDispute?: unknown }).simulateDispute === 'function'
  );
}

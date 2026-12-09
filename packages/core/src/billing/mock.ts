import {
  isMockPaymentsProvider,
  signRazorpayBody,
  type MockCheckoutOutcome,
  type MockEmittedEvent,
  type MockPaymentStore,
} from '@spectra/payments';
import { AppError } from '@spectra/shared-types';
import { Types, type Model } from 'mongoose';
import { assertCan } from '../authz/policy';
import { currentContext } from '../context';
import { enqueue, type OutboxModel } from '../jobs/outbox';
import type { MockPaymentStateDoc } from './models';
import { ingestPaymentWebhook } from './payments';
import type { BillingDeps } from './wallet';

/**
 * Mock payments plumbing (development and test only). The mock provider's state lives in MongoDB
 * so the web app and the worker see the same "provider"; its events are delivered by a queued job
 * that signs them with the webhook secret and feeds them through the normal webhook ingress.
 */

export function mongoMockPaymentStore(model: Model<MockPaymentStateDoc>): MockPaymentStore {
  const put = async (
    kind: MockPaymentStateDoc['kind'],
    key: string,
    data: object,
    extra: object = {},
  ) => {
    await model.updateOne({ kind, key }, { $set: { data, ...extra } }, { upsert: true });
  };
  const get = async <T>(kind: MockPaymentStateDoc['kind'], key: string) =>
    ((await model.findOne({ kind, key }).lean())?.data ?? null) as T | null;
  return {
    getOrder: (id) => get('order', id),
    saveOrder: (o) => put('order', o.id, o),
    getPayment: (id) => get('payment', id),
    savePayment: (p) => put('payment', p.id, p, { orderId: p.orderId }),
    paymentsForOrder: async (orderId) =>
      (await model.find({ kind: 'payment', orderId }).lean()).map((d) => d.data as never),
    refundByRef: async (ref) =>
      ((await model.findOne({ kind: 'refund', ref }).lean())?.data ?? null) as never,
    getRefund: (id) => get('refund', id),
    refundsForPayment: async (paymentId) =>
      (await model.find({ kind: 'refund', 'data.paymentId': paymentId }).lean()).map(
        (d) => d.data as never,
      ),
    saveRefund: (r) => put('refund', r.id, r, { ref: r.ref }),
  };
}

/** The mock "provider" sends its webhooks a moment later, like the real one. */
export function mockPaymentEmitter(outbox: OutboxModel, now: () => Date, delayMs = 500) {
  return async (ev: MockEmittedEvent) => {
    await enqueue(
      outbox,
      null,
      {
        type: 'mock.payment_webhook',
        dedupKey: `mock-payment:${ev.eventId}`,
        payload: { eventId: ev.eventId, body: ev.body },
        availableAt: new Date(now().getTime() + delayMs),
      },
      now(),
    );
  };
}

/** Worker: delivers one mock provider event through the real (signed) webhook path. */
export async function deliverMockPaymentEvent(deps: BillingDeps, payload: Record<string, unknown>) {
  if (deps.config.production || deps.payments.name !== 'mock') {
    return { status: 'rejected' as const, reason: 'not mock' };
  }
  const body = Buffer.from(typeof payload.body === 'string' ? payload.body : '');
  return ingestPaymentWebhook(
    deps,
    body,
    signRazorpayBody(body, deps.config.webhookSecret),
    typeof payload.eventId === 'string' ? payload.eventId : '',
  );
}

/** Simulated checkout (mock provider only): the user "pays", fails or pays without a webhook. */
export async function simulateMockCheckout(
  deps: BillingDeps,
  args: { orderId: string; outcome: MockCheckoutOutcome },
) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'wallet.view_ledger');
  if (deps.config.production || !isMockPaymentsProvider(deps.payments)) {
    throw new AppError('FORBIDDEN', 'Simulated payments are only available in test mode');
  }
  if (!Types.ObjectId.isValid(args.orderId)) throw new AppError('NOT_FOUND', 'Payment not found');
  const order = await deps.billing.PaymentOrder.findOne({
    _id: new Types.ObjectId(args.orderId),
    organizationId: tenant.organizationId,
  }).lean();
  if (!order?.providerOrderId || order.status === 'credited') {
    throw new AppError('NOT_FOUND', 'Payment not found');
  }
  // 5e-S04: paying needs the permission that matches the order (admins only view the ledger).
  assertCan(ctx, order.purpose === 'recharge' ? 'wallet.recharge' : 'subscription.pay');
  if (!['success', 'success_silent', 'failure'].includes(args.outcome)) {
    throw new AppError('VALIDATION_FAILED', 'Unknown outcome');
  }
  const payment = await deps.payments.simulateCheckout(order.providerOrderId, args.outcome);
  // No status refresh here: the result page polls `getPaymentOrder`, like after a real checkout.
  return { providerPaymentId: payment.providerPaymentId, status: payment.status };
}

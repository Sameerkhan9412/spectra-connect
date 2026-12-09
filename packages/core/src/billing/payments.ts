import { createHash } from 'node:crypto';
import { isDuplicateKeyError, trusted } from '@spectra/database';
import { taxOnCredit } from '@spectra/billing-math';
import {
  parseRazorpayWebhook,
  isPaymentsProviderError,
  validEventId,
  verifyCheckoutSignature,
  verifyRazorpayWebhookSignature,
  type CheckoutConfig,
  type PaymentEvent,
  type ProviderPayment,
} from '@spectra/payments';
import { AppError } from '@spectra/shared-types';
import { Types } from 'mongoose';
import { z } from 'zod';
import { recordAudit } from '../audit';
import { assertCan } from '../authz/policy';
import {
  currentContext,
  runWithContext,
  systemTenantContext,
  type RequestContext,
} from '../context';
import { enqueue, PermanentJobError } from '../jobs/outbox';
import { openCase } from './cases';
import { recordOutcomeChange, recordReconciliation } from './recon-history';
import type { PaymentOrderDoc } from './models';
import { handleDisputeEvent, handleRefundEvent } from './refunds';
import { activateSubscriptionPeriod, ensureSubscription } from './subscriptions';
import {
  big,
  ensureWallet,
  isLedgerReplay,
  loadWallet,
  postInTxn,
  type BillingDeps,
  moneyTxn,
} from './wallet';

/**
 * Recharges and subscription payments (BILL-003/011/012/026/027, SM-005/009, BILLING_DESIGN §6).
 *
 * Credit happens only on an authoritative, amount-matched capture, triggered by the first of:
 * a signature-verified webhook, a server-side API fetch (result-page polling, checkout callback
 * hint, sweeper). The order ↔ organization mapping comes from our database, never from payload
 * notes. One credit per order is enforced by the conditional order transition *and* the unique
 * ledger key `recharge:{orderId}`; payment IDs and webhook event IDs are unique as well.
 */

export const PAYMENT_WEBHOOK_MAX_BYTES = 1024 * 1024;
const ORDER_TTL_MS = 30 * 60 * 1000;
const SWEEP_EVERY_MS = 5 * 60 * 1000;
const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
/** Consecutive failed checks of one order before a case asks someone to look (R53). */
const CHECK_FAILURES_BEFORE_CASE = 5;

/**
 * R53: Razorpay does not expire orders, so an unpaid order is never dropped. It is simply asked
 * about less often as it ages (by age of the order: next check after this long).
 */
export function orderSweepDelay(ageMs: number): number {
  if (ageMs < DAY_MS) return SWEEP_EVERY_MS;
  if (ageMs < 7 * DAY_MS) return HOUR_MS;
  if (ageMs < 30 * DAY_MS) return DAY_MS;
  if (ageMs < 180 * DAY_MS) return 7 * DAY_MS;
  return 30 * DAY_MS;
}
const CAPTURE_AFTER_MS = 15 * 60 * 1000;
const ORDERS_PER_HOUR = 10;
const REFRESH_THROTTLE_MS = 10_000;

const CREDITABLE: PaymentOrderDoc['status'][] = [
  'created',
  'attempted',
  'expired',
  'failed',
  'paid',
];

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw new AppError('VALIDATION_FAILED', 'Invalid input', {
      fields: r.error.issues.map((i) => i.path.join('.')),
    });
  }
  return r.data;
}

const orderView = (o: PaymentOrderDoc) => ({
  id: o._id.toString(),
  purpose: o.purpose,
  status: o.status,
  creditAmountPaise: big(o.creditAmountPaise).toString(),
  taxAmountPaise: big(o.taxAmountPaise).toString(),
  taxRateBps: o.taxRateBps,
  totalPaise: big(o.totalPaise).toString(),
  createdAt: o.createdAt.toISOString(),
  creditedAt: o.creditedAt?.toISOString() ?? null,
});
export type OrderView = ReturnType<typeof orderView>;

const rechargeInput = z.strictObject({
  creditAmountPaise: z.string().regex(/^\d{1,12}$/),
  clientRequestKey: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
});

/** Recharge quote shown before paying (BR-023: GST shown separately, rate PLACEHOLDER). */
export function quoteRecharge(deps: BillingDeps, creditPaise: bigint) {
  const tax = taxOnCredit(creditPaise, deps.config.gstRateBps);
  return {
    creditPaise,
    taxPaise: tax,
    totalPaise: creditPaise + tax,
    taxRateBps: deps.config.gstRateBps,
  };
}

async function createOrder(
  deps: BillingDeps,
  ctx: RequestContext,
  args: {
    purpose: 'recharge' | 'subscription';
    creditPaise: bigint;
    clientRequestKey: string;
    subscriptionId?: Types.ObjectId;
  },
): Promise<{ order: OrderView; checkout: CheckoutConfig | null }> {
  const tenant = ctx.tenant!;
  const actorId = ctx.actor.kind === 'user' ? ctx.actor.userId : 'system';
  const now = deps.now();
  const q = quoteRecharge(deps, args.creditPaise);
  let order = await deps.billing.PaymentOrder.findOne({
    organizationId: tenant.organizationId,
    clientRequestKey: args.clientRequestKey,
  }).lean();
  if (order) {
    // FS-44: the same request key reuses the same order (double click, retry after a timeout).
    if (big(order.creditAmountPaise) !== args.creditPaise || order.purpose !== args.purpose) {
      throw new AppError('IDEMPOTENCY_KEY_REUSED', 'This request key was used for another payment');
    }
  } else {
    order = await moneyTxn(deps, async (session) => {
      // Serialize per organization so the hourly limit cannot be raced.
      await deps.billing.Wallet.updateOne(
        { organizationId: tenant.organizationId },
        { $set: { updatedAt: now } },
        { session },
      );
      const recent = await deps.billing.PaymentOrder.countDocuments(
        {
          organizationId: tenant.organizationId,
          createdAt: trusted({ $gte: new Date(now.getTime() - 3600_000) }) as unknown as Date,
        },
        { session },
      );
      if (recent >= ORDERS_PER_HOUR) {
        throw new AppError('RATE_LIMITED', 'Too many payment attempts. Try again in an hour.');
      }
      const [created] = await deps.billing.PaymentOrder.create(
        [
          {
            organizationId: tenant.organizationId,
            purpose: args.purpose,
            clientRequestKey: args.clientRequestKey,
            provider: deps.payments.name,
            creditAmountPaise: q.creditPaise,
            taxAmountPaise: q.taxPaise,
            taxRateBps: q.taxRateBps,
            totalPaise: q.totalPaise,
            currency: 'INR',
            status: 'created',
            ...(args.subscriptionId ? { subscriptionId: args.subscriptionId } : {}),
            createdBy: actorId,
            expiresAt: new Date(now.getTime() + ORDER_TTL_MS),
            sweepAt: new Date(now.getTime() + SWEEP_EVERY_MS),
          },
        ],
        { session },
      );
      await recordAudit(
        deps.core,
        ctx,
        {
          action: `billing.${args.purpose}_order_created`,
          target: { kind: 'payment_order', id: created!._id.toString() },
          diff: { creditPaise: q.creditPaise.toString(), totalPaise: q.totalPaise.toString() },
        },
        session,
        now,
      );
      return created!.toObject();
    }).catch((err: unknown) => {
      if (isDuplicateKeyError(err)) {
        throw new AppError('CONFLICT', 'This payment is already being created; try again');
      }
      throw err;
    });
  }
  if (order.status === 'credited') {
    return { order: orderView(order), checkout: null };
  }
  if (!order.providerOrderId) {
    // Provider call outside any transaction (BILLING_DESIGN §1.6).
    let providerOrderId: string;
    try {
      ({ providerOrderId } = await deps.payments.createOrder({
        amountPaise: big(order.totalPaise),
        receipt: order._id.toString(),
        notes: { paymentOrderId: order._id.toString() },
      }));
    } catch (err) {
      if (isPaymentsProviderError(err)) {
        throw new AppError(
          'TEMPORARILY_UNAVAILABLE',
          'The payment service is not responding. Try again.',
        );
      }
      throw err;
    }
    const set = await deps.billing.PaymentOrder.findOneAndUpdate(
      {
        _id: order._id,
        organizationId: tenant.organizationId,
        providerOrderId: trusted({ $exists: false }) as unknown as string,
      },
      { $set: { providerOrderId } },
      { returnDocument: 'after' },
    ).lean();
    order =
      set ??
      (await deps.billing.PaymentOrder.findOne({
        _id: order._id,
        organizationId: tenant.organizationId,
      }).lean())!;
  }
  return {
    order: orderView(order),
    checkout: deps.payments.checkoutConfig(order.providerOrderId!, big(order.totalPaise)),
  };
}

/** BILL-011: owner / billing manager starts a recharge. */
export async function createRechargeOrder(deps: BillingDeps, input: unknown) {
  const ctx = currentContext();
  assertCan(ctx, 'wallet.recharge');
  const data = parse(rechargeInput, input);
  const credit = BigInt(data.creditAmountPaise);
  if (credit < deps.config.rechargeMinPaise || credit > deps.config.rechargeMaxPaise) {
    throw new AppError('VALIDATION_FAILED', 'Amount outside the allowed range', {
      fields: ['creditAmountPaise'],
      min: deps.config.rechargeMinPaise.toString(),
      max: deps.config.rechargeMaxPaise.toString(),
    });
  }
  await ensureWallet(deps, ctx!.tenant!.organizationId);
  return createOrder(deps, ctx!, {
    purpose: 'recharge',
    creditPaise: credit,
    clientRequestKey: data.clientRequestKey,
  });
}

/** BILL-003 / ADR-009: pay the subscription (first period or renewal) with a per-period order. */
export async function createSubscriptionOrder(deps: BillingDeps, input: unknown) {
  const ctx = currentContext();
  assertCan(ctx, 'subscription.pay');
  const data = parse(
    z.strictObject({ clientRequestKey: rechargeInput.shape.clientRequestKey }),
    input,
  );
  const sub = await ensureSubscription(deps, ctx!.tenant!.organizationId);
  if (sub.status === 'cancelled' || sub.cancelAtPeriodEnd) {
    throw new AppError('CONFLICT', 'This subscription is cancelled');
  }
  await ensureWallet(deps, ctx!.tenant!.organizationId);
  return createOrder(deps, ctx!, {
    purpose: 'subscription',
    creditPaise: big(sub.pricePaise),
    clientRequestKey: data.clientRequestKey,
    subscriptionId: sub._id,
  });
}

type CreditOutcome =
  'credited' | 'already' | 'not_captured' | 'mismatch' | 'unknown_order' | 'extra_payment';

async function findOrderForProvider(
  deps: BillingDeps,
  providerOrderId: string | null,
  correlationId: string,
): Promise<PaymentOrderDoc | null> {
  if (!providerOrderId) return null;
  // The order ↔ organization mapping comes only from our database (BILL-011).
  return runWithContext(
    { actor: { kind: 'system', job: 'webhook-processor' }, correlationId },
    () =>
      deps.billing.PaymentOrder.findOne({ provider: deps.payments.name, providerOrderId })
        .setOptions({ crossTenant: 'map provider order to organization' })
        .lean(),
  );
}

/**
 * T6 (DATA_MODEL §4): records the payment and, for a matching capture, credits the order once.
 * Safe to call any number of times, concurrently, from any trigger.
 */
export async function creditFromPayment(
  deps: BillingDeps,
  p: ProviderPayment,
  via: 'webhook' | 'api' | 'sweeper',
  correlationId: string,
  /**
   * 5e-S05: request paths pass the order they already loaded inside the tenant scope (no
   * cross-tenant lookup from request code) and the user who triggered the check (audit).
   */
  known?: { order: PaymentOrderDoc; triggeredBy?: string },
): Promise<CreditOutcome> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await creditOnce(deps, p, via, correlationId, known);
    } catch (err) {
      // 5e-B11: a concurrent first insert of the same payment, or a case upsert race, aborts
      // the transaction; run it again (the second run sees the committed state).
      if (isDuplicateKeyError(err) && !isLedgerReplay(err) && attempt < 3) continue;
      throw err;
    }
  }
}

async function creditOnce(
  deps: BillingDeps,
  p: ProviderPayment,
  via: 'webhook' | 'api' | 'sweeper',
  correlationId: string,
  known?: { order: PaymentOrderDoc; triggeredBy?: string },
): Promise<CreditOutcome> {
  const order =
    known && known.order.providerOrderId === p.providerOrderId
      ? known.order
      : await findOrderForProvider(deps, p.providerOrderId, correlationId);
  if (!order) {
    await openCase(deps, {
      kind: 'unknown_order',
      dedupKey: `unknown_order:${p.providerPaymentId}`,
      refs: { providerPaymentId: p.providerPaymentId, providerOrderId: p.providerOrderId ?? '' },
      actual: p.amountPaise.toString(),
      openedBy: via,
    });
    return 'unknown_order';
  }
  const org = order.organizationId;
  const ctx = systemTenantContext('billing-credit', org, correlationId);
  const now = deps.now();
  return runWithContext(ctx, async () => {
    try {
      return await moneyTxn(deps, async (session): Promise<CreditOutcome> => {
        // SM-009: record the payment (unique provider payment ID, BILL-012).
        let payment = await deps.billing.Payment.findOne(
          { organizationId: org, provider: order.provider, providerPaymentId: p.providerPaymentId },
          null,
          { session },
        ).lean();
        // 5e-B02/S01: only a capture with nothing refunded can credit. A payment the provider
        // reports as refunded (auto-refund of an uncaptured payment, or refunded before we
        // credited it) is recorded and investigated, never credited.
        const refundedAlready = p.status === 'refunded' || p.amountRefundedPaise > 0n;
        const status =
          p.status === 'captured' && !refundedAlready
            ? 'captured'
            : refundedAlready
              ? 'refunded'
              : p.status === 'failed'
                ? 'failed'
                : 'authorized';
        if (!payment) {
          const [created] = await deps.billing.Payment.create(
            [
              {
                organizationId: org,
                orderId: order._id,
                provider: order.provider,
                providerPaymentId: p.providerPaymentId,
                amountPaise: p.amountPaise,
                currency: p.currency,
                ...(p.method ? { method: p.method.slice(0, 30) } : {}),
                status,
                ...(status === 'captured' ? { capturedAt: now } : {}),
                credited: false,
                refundedPaise: 0n,
                walletRefundedPaise: 0n,
              },
            ],
            { session },
          );
          payment = created!.toObject();
        } else if (
          (payment.status === 'authorized' && status !== 'authorized') ||
          // 6d-B01: a payment first reported failed can later be authorized or captured
          // (late authorization); it must not stay "failed" (not refundable) once it credits.
          (payment.status === 'failed' && (status === 'authorized' || status === 'captured'))
        ) {
          await deps.billing.Payment.updateOne(
            { _id: payment._id, organizationId: org, status: payment.status },
            {
              $set: { status, ...(status === 'captured' ? { capturedAt: now } : {}) },
              $inc: { version: 1 },
            },
            { session },
          );
          payment = { ...payment, status };
        }
        if (refundedAlready && !payment.credited) {
          await openCase(
            deps,
            {
              kind: 'refunded_before_credit',
              dedupKey: `refunded_before_credit:${p.providerPaymentId}`,
              organizationId: org,
              refs: { orderId: order._id.toString(), providerPaymentId: p.providerPaymentId },
              actual: `${p.status}; refunded ${p.amountRefundedPaise.toString()}`,
              openedBy: via,
            },
            session,
          );
        }
        if (status !== 'captured') {
          await deps.billing.PaymentOrder.updateOne(
            { _id: order._id, organizationId: org, status: 'created' },
            { $set: { status: 'attempted' }, $inc: { version: 1 } },
            { session },
          );
          return 'not_captured';
        }
        if (payment.credited) return 'already';
        // FS-04: amount, currency and order must match; otherwise no credit and a case.
        if (p.amountPaise !== big(order.totalPaise) || p.currency !== 'INR') {
          await openCase(
            deps,
            {
              kind: 'amount_mismatch',
              dedupKey: `amount_mismatch:${p.providerPaymentId}`,
              organizationId: org,
              refs: { orderId: order._id.toString(), providerPaymentId: p.providerPaymentId },
              expected: `${big(order.totalPaise).toString()} INR`,
              actual: `${p.amountPaise.toString()} ${p.currency}`,
              openedBy: via,
            },
            session,
          );
          return 'mismatch';
        }
        const current = await deps.billing.PaymentOrder.findOne(
          { _id: order._id, organizationId: org },
          null,
          { session },
        ).lean();
        if (!current) throw new PermanentJobError('order vanished');
        if (current.status === 'credited') {
          // BILL-012: a second captured payment on a credited order → case + refund workflow.
          await openCase(
            deps,
            {
              kind: 'extra_payment',
              dedupKey: `extra_payment:${p.providerPaymentId}`,
              organizationId: org,
              refs: { orderId: order._id.toString(), providerPaymentId: p.providerPaymentId },
              actual: p.amountPaise.toString(),
              openedBy: via,
            },
            session,
          );
          return 'extra_payment';
        }
        const moved = await deps.billing.PaymentOrder.updateOne(
          {
            _id: order._id,
            organizationId: org,
            version: current.version,
            status: trusted({ $in: CREDITABLE }),
          },
          {
            $set: { status: 'credited', creditedPaymentId: payment._id, creditedAt: now },
            $inc: { version: 1 },
          },
          { session },
        );
        if (moved.modifiedCount !== 1) throw new AppError('CONFLICT', 'order changed concurrently');
        if (current.purpose === 'recharge') {
          const wallet = await loadWallet(deps, org, session);
          await postInTxn(
            deps,
            session,
            wallet,
            [{ type: 'RECHARGE_CREDIT', amount: big(current.creditAmountPaise) }],
            {
              idempotencyKey: `recharge:${order._id.toString()}`,
              ref: { kind: 'payment', id: p.providerPaymentId, label: 'Recharge' },
              ctx,
            },
          );
        } else {
          await activateSubscriptionPeriod(deps, session, current, ctx);
        }
        await deps.billing.Payment.updateOne(
          { _id: payment._id, organizationId: org, credited: false },
          { $set: { credited: true }, $inc: { version: 1 } },
          { session },
        );
        await recordAudit(
          deps.core,
          ctx,
          {
            action:
              current.purpose === 'recharge'
                ? 'billing.recharge_credited'
                : 'subscription.payment_credited',
            target: { kind: 'payment_order', id: order._id.toString() },
            diff: {
              creditPaise: big(current.creditAmountPaise).toString(),
              via,
              ...(known?.triggeredBy ? { triggeredBy: known.triggeredBy } : {}),
            },
          },
          session,
          now,
        );
        await enqueue(
          deps.outbox,
          session,
          {
            type: 'billing.notify',
            organizationId: org,
            dedupKey: `credited:${order._id.toString()}`,
            payload: {
              organizationId: org.toString(),
              kind: `${current.purpose}_credited`,
              orderId: order._id.toString(),
            },
          },
          now,
        );
        return 'credited';
      });
    } catch (err) {
      if (isLedgerReplay(err)) return 'already';
      throw err;
    }
  });
}

/** Server-side API check of an order (trigger b of BILL-011). */
async function refreshFromProvider(
  deps: BillingDeps,
  order: PaymentOrderDoc,
  via: 'api' | 'sweeper',
  correlationId: string,
  triggeredBy?: string,
): Promise<{ credited: boolean; unreadable: string[] }> {
  const unreadable: string[] = [];
  let credited = order.status === 'credited';
  let creditedNow = false;
  if (!order.providerOrderId) return { credited: false, unreadable };
  const payments = await deps.payments.fetchOrderPayments(order.providerOrderId, (ref) =>
    unreadable.push(ref),
  );
  // R53: one record that cannot be processed never blocks the others; the first error is
  // reported after all of them were tried.
  let failure: unknown;
  for (const p of payments) {
    if (p.providerOrderId !== order.providerOrderId) continue;
    try {
      let payment = p;
      // 5e-B12: never capture an extra authorized payment once the order is credited; the
      // provider voids it automatically instead of charging the customer twice.
      if (p.status === 'authorized' && credited) continue;
      // Authorized but not captured (auto-capture not in effect): capture once it is old enough
      // and the amount matches; the provider auto-refunds uncaptured payments otherwise (P1).
      if (
        p.status === 'authorized' &&
        p.amountPaise === big(order.totalPaise) &&
        deps.now().getTime() - order.createdAt.getTime() >= CAPTURE_AFTER_MS
      ) {
        payment = await deps.payments.capturePayment(p.providerPaymentId, p.amountPaise);
      }
      if (
        payment.status === 'captured' ||
        payment.status === 'failed' ||
        payment.status === 'refunded'
      ) {
        const r = await creditFromPayment(deps, payment, via, correlationId, {
          order,
          ...(triggeredBy ? { triggeredBy } : {}),
        });
        if (r === 'credited') creditedNow = true;
        if (r === 'credited' || r === 'already') credited = true;
      }
    } catch (err) {
      failure ??= err;
    }
  }
  for (const ref of unreadable) {
    await openCase(deps, {
      kind: 'payment_record_unreadable',
      dedupKey: `payment_record_unreadable:${order._id.toString()}:${ref}`,
      organizationId: order.organizationId,
      refs: { orderId: order._id.toString(), providerPaymentId: ref },
      openedBy: via,
    });
  }
  if (creditedNow) {
    await recordReconciliation(deps, {
      organizationId: order.organizationId,
      kind: 'order',
      id: order._id,
      via,
      outcome: 'credited',
    });
  }
  if (failure) throw failure instanceof Error ? failure : new Error('payment processing failed');
  return { credited, unreadable };
}

/** 5e-S04: paying (and provider checks) needs the permission that matches the order. */
function assertCanPay(ctx: RequestContext | undefined, purpose: 'recharge' | 'subscription') {
  return assertCan(ctx, purpose === 'recharge' ? 'wallet.recharge' : 'subscription.pay');
}

function canPay(ctx: RequestContext | undefined, purpose: 'recharge' | 'subscription') {
  try {
    assertCanPay(ctx, purpose);
    return true;
  } catch {
    return false;
  }
}

/** Claims the per-order API-check slot (throttle shared by polling and checkout hints). */
async function claimProviderCheck(deps: BillingDeps, order: PaymentOrderDoc, now: Date) {
  if (
    order.status === 'credited' ||
    !order.providerOrderId ||
    (order.lastCheckedAt && now.getTime() - order.lastCheckedAt.getTime() < REFRESH_THROTTLE_MS)
  ) {
    return false;
  }
  const claimed = await deps.billing.PaymentOrder.updateOne(
    {
      _id: order._id,
      organizationId: order.organizationId,
      ...(order.lastCheckedAt
        ? { lastCheckedAt: order.lastCheckedAt }
        : { lastCheckedAt: trusted({ $exists: false }) }),
    },
    { $set: { lastCheckedAt: now } },
  );
  return claimed.modifiedCount === 1;
}

/** Result-page polling: the status, plus a throttled API check while not yet credited. */
export async function getPaymentOrder(deps: BillingDeps, orderId: string) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'wallet.view_ledger');
  if (!Types.ObjectId.isValid(orderId)) throw new AppError('NOT_FOUND', 'Payment not found');
  let order = await deps.billing.PaymentOrder.findOne({
    _id: new Types.ObjectId(orderId),
    organizationId: tenant.organizationId,
  }).lean();
  if (!order) throw new AppError('NOT_FOUND', 'Payment not found');
  // Read-only roles see the status; only roles that may pay trigger provider checks (5e-S04).
  if (canPay(ctx, order.purpose)) {
    if (await claimProviderCheck(deps, order, deps.now())) {
      try {
        const by = ctx!.actor.kind === 'user' ? ctx!.actor.userId : undefined;
        await refreshFromProvider(deps, order, 'api', ctx!.correlationId, by);
      } catch (err) {
        if (!isPaymentsProviderError(err)) throw err;
        // The sweeper and webhooks will catch up; the page keeps saying "confirming".
      }
      order = (await deps.billing.PaymentOrder.findOne({
        _id: order._id,
        organizationId: tenant.organizationId,
      }).lean())!;
    }
  }
  return orderView(order);
}

/**
 * Checkout callback (BILL-011): a client hint only. The signature is checked for Razorpay, then
 * the server fetches the payment from the provider API and acts only on what the API returns.
 */
export async function confirmCheckout(
  deps: BillingDeps,
  input: { orderId: string; providerPaymentId: string; signature?: string },
) {
  const ctx = currentContext();
  const { tenant, actor } = assertCan(ctx, 'wallet.view_ledger');
  const data = parse(
    z.strictObject({
      orderId: z.string().refine((v) => Types.ObjectId.isValid(v)),
      providerPaymentId: z.string().regex(/^[A-Za-z0-9_]{3,64}$/),
      signature: z.string().max(200).optional(),
    }),
    input,
  );
  const order = await deps.billing.PaymentOrder.findOne({
    _id: new Types.ObjectId(data.orderId),
    organizationId: tenant.organizationId,
  }).lean();
  if (!order?.providerOrderId) throw new AppError('NOT_FOUND', 'Payment not found');
  assertCanPay(ctx, order.purpose);
  // 5e-S02: no provider call for a credited order, and at most one check per order per 10 s.
  if (!(await claimProviderCheck(deps, order, deps.now()))) return orderView(order);
  if (deps.payments.name !== 'mock') {
    const ok = verifyCheckoutSignature(
      order.providerOrderId,
      data.providerPaymentId,
      data.signature,
      deps.config.checkoutKeySecret ?? '',
    );
    if (!ok) return orderView(order); // ignore a bad hint; webhooks and the sweeper decide
  }
  try {
    const p = await deps.payments.fetchPayment(data.providerPaymentId);
    if (p.providerOrderId === order.providerOrderId) {
      await creditFromPayment(deps, p, 'api', ctx!.correlationId, {
        order,
        triggeredBy: actor.userId,
      });
    }
  } catch (err) {
    if (!isPaymentsProviderError(err)) throw err;
  }
  const fresh = await deps.billing.PaymentOrder.findOne({
    _id: order._id,
    organizationId: tenant.organizationId,
  }).lean();
  return orderView(fresh ?? order);
}

export type PaymentIngestResult =
  | { status: 'accepted'; eventId: string }
  | { status: 'duplicate' }
  | { status: 'rejected'; reason: 'signature' | 'too_large' | 'event_id' };

/** Webhook ingress: verify on raw bytes → store encrypted once → enqueue processing → 2xx fast. */
export async function ingestPaymentWebhook(
  deps: BillingDeps,
  rawBody: Buffer,
  signature: string | null | undefined,
  eventIdHeader: string | null | undefined,
): Promise<PaymentIngestResult> {
  if (rawBody.length > PAYMENT_WEBHOOK_MAX_BYTES)
    return { status: 'rejected', reason: 'too_large' };
  if (!verifyRazorpayWebhookSignature(rawBody, signature, deps.config.webhookSecret)) {
    return { status: 'rejected', reason: 'signature' };
  }
  const providerEventId = validEventId(eventIdHeader);
  if (!providerEventId) return { status: 'rejected', reason: 'event_id' };
  const now = deps.now();
  const id = new Types.ObjectId();
  // 5e-S03: the event-ID header is not signed, so the signed body is deduplicated as well; a
  // captured body replayed under new event IDs is stored once.
  const bodyHash = createHash('sha256').update(rawBody).digest('hex');
  try {
    await moneyTxn(deps, async (session) => {
      await deps.webhooks.create(
        [
          {
            _id: id,
            source: 'razorpay',
            dedupKey: `razorpay:${providerEventId}`, // P3: unique per event
            bodyHash,
            payloadEnc: deps.box.encrypt(rawBody),
            status: 'received',
            receivedAt: now,
            attempts: 0,
          },
        ],
        { session },
      );
      await enqueue(
        deps.outbox,
        session,
        {
          type: 'payments.webhook_process',
          dedupKey: `payments-webhook:${id.toString()}`,
          payload: { eventId: id.toString(), providerEventId },
        },
        now,
      );
    });
  } catch (err) {
    if (isDuplicateKeyError(err)) return { status: 'duplicate' };
    throw err;
  }
  return { status: 'accepted', eventId: id.toString() };
}

/** Worker: processes one stored payment webhook (idempotent). */
export async function processPaymentWebhook(
  deps: BillingDeps,
  eventId: string,
  providerEventId: string,
): Promise<void> {
  if (!Types.ObjectId.isValid(eventId)) throw new PermanentJobError('bad event id');
  const ev = await deps.webhooks.findById(eventId).lean();
  if (!ev || ev.source !== 'razorpay') throw new PermanentJobError('payment webhook not found');
  if (ev.status === 'processed') return;
  await deps.webhooks.updateOne({ _id: ev._id }, { $inc: { attempts: 1 } });
  let event: PaymentEvent;
  try {
    event = parseRazorpayWebhook(deps.box.decrypt(ev.payloadEnc), providerEventId);
  } catch {
    await deps.webhooks.updateOne(
      { _id: ev._id },
      { $set: { status: 'failed', processedAt: deps.now() } },
    );
    throw new PermanentJobError('malformed payment webhook');
  }
  const correlationId = `payments-webhook:${eventId}`;
  let outcome = 'ignored';
  if (event.kind === 'payment') {
    outcome = await creditFromPayment(deps, event.payment, 'webhook', correlationId);
  } else if (event.kind === 'refund') {
    outcome = await handleRefundEvent(deps, event, correlationId);
  } else if (event.kind === 'dispute') {
    outcome = await handleDisputeEvent(deps, event, correlationId);
  }
  await deps.webhooks.updateOne(
    { _id: ev._id },
    { $set: { status: 'processed', outcome: { [event.kind]: outcome }, processedAt: deps.now() } },
  );
}

/** After a failed check: counts it and, when it keeps failing, opens a case (R53). */
async function noteCheckFailure(
  deps: BillingDeps,
  sys: RequestContext,
  order: PaymentOrderDoc,
  err: unknown,
) {
  const failures = (order.checkFailures ?? 0) + 1;
  await runWithContext(sys, () =>
    deps.billing.PaymentOrder.updateOne(
      { _id: order._id },
      { $set: { checkFailures: failures } },
    ).setOptions({ crossTenant: 'payment sweeper failure count' }),
  );
  await recordOutcomeChange(
    deps,
    {
      kind: 'order',
      id: order._id,
      organizationId: order.organizationId,
      ...(order.lastOutcome ? { lastOutcome: order.lastOutcome } : {}),
    },
    'sweeper',
    'check_failed',
    (err as Error).name,
  );
  if (failures >= CHECK_FAILURES_BEFORE_CASE) {
    await openCase(deps, {
      kind: 'order_check_failing',
      dedupKey: `order_check_failing:${order._id.toString()}`,
      organizationId: order.organizationId,
      refs: { orderId: order._id.toString(), providerOrderId: order.providerOrderId ?? '' },
      actual: `${failures} consecutive failures`,
      openedBy: 'sweeper',
    });
  }
}

/**
 * Sweeper (every 5 min, BILLING_DESIGN §6.1): uncredited orders are checked against the provider
 * API; captured payments are credited; unpaid orders past their TTL are marked expired on our side
 * (a late capture still credits them, FS-45). Orders of any age stay in the sweep (R53), less often
 * as they age. Each run is bounded by `limit`; orders younger than a day are taken first so a
 * backlog of old ones cannot delay a customer who just paid.
 */
export async function sweepPaymentOrders(
  deps: BillingDeps,
  limit = 50,
): Promise<{ checked: number }> {
  const now = deps.now();
  const correlationId = `sweep:${now.getTime()}`;
  const sys: RequestContext = { actor: { kind: 'system', job: 'scheduler' }, correlationId };
  const find = (createdAt: Record<string, Date>, n: number) =>
    runWithContext(sys, () =>
      deps.billing.PaymentOrder.find({
        status: trusted({ $in: CREDITABLE }) as unknown as 'created',
        provider: deps.payments.name, // 6d-B07: never check one provider's orders with another
        sweepAt: trusted({ $lte: now }) as unknown as Date,
        createdAt: trusted(createdAt) as unknown as Date,
        providerOrderId: trusted({ $type: 'string' }) as unknown as string,
      })
        .setOptions({ crossTenant: 'payment sweeper' })
        .sort({ sweepAt: 1 })
        .limit(n)
        .lean(),
    );
  const dayAgo = new Date(now.getTime() - DAY_MS);
  // A fifth of each run is kept for older orders, so they are never starved either.
  const older = Math.max(1, Math.floor(limit / 5));
  const recent = await find({ $gt: dayAgo }, Math.max(limit - older, 1));
  const due = [...recent, ...(await find({ $lte: dayAgo }, Math.max(limit - recent.length, 1)))];
  let checked = 0;
  for (const order of due) {
    const delay = orderSweepDelay(now.getTime() - order.createdAt.getTime());
    const claimed = await runWithContext(sys, () =>
      deps.billing.PaymentOrder.updateOne(
        { _id: order._id, sweepAt: order.sweepAt },
        { $set: { sweepAt: new Date(now.getTime() + delay) } },
      ).setOptions({ crossTenant: 'payment sweeper claim' }),
    );
    if (claimed.modifiedCount !== 1) continue;
    checked++;
    try {
      await refreshFromProvider(deps, order, 'sweeper', correlationId);
    } catch (err) {
      deps.log?.warn(
        { orderId: order._id.toString(), err: (err as Error).name },
        'sweeper check failed',
      );
      await noteCheckFailure(deps, sys, order, err).catch(() => undefined);
      continue;
    }
    if (order.checkFailures) {
      await runWithContext(sys, () =>
        deps.billing.PaymentOrder.updateOne(
          { _id: order._id },
          { $unset: { checkFailures: '', lastOutcome: '' } },
        ).setOptions({ crossTenant: 'payment sweeper recovery' }),
      );
    }
    if (now.getTime() > order.expiresAt.getTime()) {
      await runWithContext(sys, () =>
        deps.billing.PaymentOrder.updateOne(
          {
            _id: order._id,
            status: trusted({ $in: ['created', 'attempted'] }) as unknown as 'created',
          },
          { $set: { status: 'expired' }, $inc: { version: 1 } },
        ).setOptions({ crossTenant: 'payment sweeper expiry' }),
      );
    }
  }
  return { checked };
}

export { ORDER_TTL_MS };

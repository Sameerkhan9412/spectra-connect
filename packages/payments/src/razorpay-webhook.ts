import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { PaymentEvent, ProviderPayment } from './types';

/**
 * Razorpay signatures and webhook parsing.
 *
 * Verified 02-12-2026 (PROVIDER_FACTS P2, P3):
 * - Checkout: `razorpay_signature = HMAC_SHA256(order_id + "|" + razorpay_payment_id, key_secret)`,
 *   computed with the order ID we stored (never the one the browser sends back alone).
 * - Webhooks: `X-Razorpay-Signature` = hex HMAC-SHA256 of the raw body with the webhook secret;
 *   `x-razorpay-event-id` is unique per event (dedup). Delivery is at least once and unordered;
 *   a 2xx is needed within 5 s.
 *
 * Envelope and entity field names (`event`, `payload.payment.entity.{id, amount, currency, status,
 * order_id, method, amount_refunded}`, refund and dispute entities) follow Razorpay's webhook
 * reference [VERIFY field-level shapes against current docs before live use]. Unknown events are
 * kept as `unknown`, never dropped silently.
 */

const hex = (s: string | null | undefined) =>
  s && /^[0-9a-f]{64}$/i.test(s.trim()) ? s.trim() : null;

function safeEqualHex(a: string, b: Buffer): boolean {
  const given = Buffer.from(a, 'hex');
  return given.length === b.length && timingSafeEqual(given, b);
}

export function verifyRazorpayWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | null | undefined,
  webhookSecret: string,
): boolean {
  const sig = hex(signatureHeader);
  if (!sig || !webhookSecret) return false;
  return safeEqualHex(sig, createHmac('sha256', webhookSecret).update(rawBody).digest());
}

export function signRazorpayBody(rawBody: Buffer, webhookSecret: string): string {
  return createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
}

export function verifyCheckoutSignature(
  providerOrderId: string,
  providerPaymentId: string,
  signature: string | null | undefined,
  keySecret: string,
): boolean {
  const sig = hex(signature);
  if (!sig || !keySecret) return false;
  const expected = createHmac('sha256', keySecret)
    .update(`${providerOrderId}|${providerPaymentId}`)
    .digest();
  return safeEqualHex(sig, expected);
}

export function signCheckout(
  providerOrderId: string,
  providerPaymentId: string,
  keySecret: string,
) {
  return createHmac('sha256', keySecret)
    .update(`${providerOrderId}|${providerPaymentId}`)
    .digest('hex');
}

/** Event IDs are opaque provider strings; anything unusual is refused (it becomes a dedup key). */
export function validEventId(id: string | null | undefined): string | null {
  return id && /^[A-Za-z0-9_.:-]{6,100}$/.test(id) ? id : null;
}

const paise = z
  .number()
  .int()
  .nonnegative()
  .refine((n) => Number.isSafeInteger(n))
  .transform((n) => BigInt(n));
const idStr = z.string().regex(/^[A-Za-z0-9_]{3,64}$/);

const paymentEntity = z.object({
  id: idStr,
  amount: paise,
  currency: z.string().length(3),
  status: z.enum(['created', 'authorized', 'captured', 'refunded', 'failed']),
  order_id: idStr.nullable().optional(),
  method: z.string().max(30).nullable().optional(),
  amount_refunded: paise.optional(),
});
const refundEntity = z.object({
  id: idStr,
  payment_id: idStr,
  amount: paise,
  status: z.enum(['pending', 'processed', 'failed']),
  notes: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional(),
});
const disputeEntity = z.object({ id: idStr, payment_id: idStr, amount: paise });

const envelope = z.object({
  event: z.string().max(80),
  payload: z.record(z.string(), z.object({ entity: z.unknown() }).optional()).default({}),
});

export function toProviderPayment(e: z.infer<typeof paymentEntity>): ProviderPayment {
  return {
    providerPaymentId: e.id,
    providerOrderId: e.order_id ?? null,
    amountPaise: e.amount,
    currency: e.currency.toUpperCase(),
    status: e.status,
    ...(e.method ? { method: e.method } : {}),
    amountRefundedPaise: e.amount_refunded ?? 0n,
  };
}

export function parsePaymentEntity(raw: unknown): ProviderPayment {
  return toProviderPayment(paymentEntity.parse(raw));
}

/** Parses a verified webhook body. Throws on malformed JSON or a malformed known event. */
export function parseRazorpayWebhook(rawBody: Buffer | string, eventId: string): PaymentEvent {
  const env = envelope.parse(JSON.parse(rawBody.toString()));
  const entity = (k: string) => env.payload[k]?.entity;
  switch (env.event) {
    case 'payment.authorized':
    case 'payment.captured':
    case 'payment.failed':
    case 'order.paid':
      return {
        kind: 'payment',
        eventId,
        event: env.event,
        payment: parsePaymentEntity(entity('payment')),
      };
    case 'refund.created':
    case 'refund.processed':
    case 'refund.failed': {
      const r = refundEntity.parse(entity('refund'));
      const notes = r.notes && !Array.isArray(r.notes) ? r.notes : {};
      const ref = typeof notes.refund_ref === 'string' ? notes.refund_ref : undefined;
      return {
        kind: 'refund',
        eventId,
        event: env.event,
        refund: {
          providerRefundId: r.id,
          providerPaymentId: r.payment_id,
          amountPaise: r.amount,
          status: r.status,
          ...(ref ? { refundRef: ref } : {}),
        },
      };
    }
    case 'payment.dispute.created':
    case 'payment.dispute.won':
    case 'payment.dispute.lost':
    case 'payment.dispute.closed':
    case 'payment.dispute.under_review':
    case 'payment.dispute.action_required': {
      const d = disputeEntity.parse(entity('dispute'));
      return {
        kind: 'dispute',
        eventId,
        event: env.event,
        dispute: {
          providerDisputeId: d.id,
          providerPaymentId: d.payment_id,
          amountPaise: d.amount,
        },
      };
    }
    default:
      return { kind: 'unknown', eventId, event: env.event };
  }
}

/** Builds a Razorpay-shaped webhook body (mock provider and tests). */
export function razorpayEventBody(
  event: string,
  entities: Record<string, Record<string, unknown>>,
  createdAt: number,
): string {
  const payload: Record<string, { entity: Record<string, unknown> }> = {};
  for (const [k, v] of Object.entries(entities)) payload[k] = { entity: v };
  return JSON.stringify({
    entity: 'event',
    event,
    contains: Object.keys(entities),
    payload,
    created_at: createdAt,
  });
}

/**
 * Payments provider contract (BILL-003/011/019/021, D-007, ADR-009). Razorpay in test mode via an
 * adapter; a mock by default. Amounts are integer paise (bigint). Card and UPI data never reach
 * the platform (BILL-027): payment entry happens only in the provider's checkout.
 */

export type PaymentsProviderName = 'mock' | 'razorpay-test' | 'razorpay-live';

export type ProviderPaymentStatus = 'created' | 'authorized' | 'captured' | 'refunded' | 'failed';

export interface ProviderPayment {
  providerPaymentId: string;
  providerOrderId: string | null;
  amountPaise: bigint;
  currency: string;
  status: ProviderPaymentStatus;
  /** Payment method name only (e.g. "upi", "card"); never instrument details. */
  method?: string;
  amountRefundedPaise: bigint;
}

export type ProviderRefundStatus = 'pending' | 'processed' | 'failed';

export interface ProviderRefund {
  providerRefundId: string;
  providerPaymentId: string;
  amountPaise: bigint;
  status: ProviderRefundStatus;
  /** Our refund ID echoed back in notes (idempotency reference, [VERIFY] echo behaviour). */
  refundRef?: string;
}

export interface ProviderDispute {
  providerDisputeId: string;
  providerPaymentId: string;
  amountPaise: bigint;
}

/** Normalized webhook events (PROVIDER_FACTS P3–P6). */
export type PaymentEvent =
  | {
      kind: 'payment';
      eventId: string;
      event: 'payment.authorized' | 'payment.captured' | 'payment.failed' | 'order.paid';
      payment: ProviderPayment;
    }
  | {
      kind: 'refund';
      eventId: string;
      event: 'refund.created' | 'refund.processed' | 'refund.failed';
      refund: ProviderRefund;
    }
  | {
      kind: 'dispute';
      eventId: string;
      event:
        | 'payment.dispute.created'
        | 'payment.dispute.won'
        | 'payment.dispute.lost'
        | 'payment.dispute.closed'
        | 'payment.dispute.under_review'
        | 'payment.dispute.action_required';
      dispute: ProviderDispute;
    }
  | { kind: 'unknown'; eventId: string; event: string };

/** What the browser needs to open checkout. Never contains a secret. */
export type CheckoutConfig =
  | {
      kind: 'razorpay';
      keyId: string;
      providerOrderId: string;
      amountPaise: string;
      currency: 'INR';
      /** 6d-S04: the checkout says "Test mode" only when it really is. */
      testMode: boolean;
    }
  | { kind: 'mock'; providerOrderId: string };

export interface PaymentsProvider {
  readonly name: PaymentsProviderName;
  readonly testMode: boolean;
  /** Creates a provider order for `amountPaise` (INR). `receipt` = our payment order ID. */
  createOrder(input: {
    amountPaise: bigint;
    receipt: string;
    notes: Record<string, string>;
  }): Promise<{ providerOrderId: string }>;
  /**
   * Payments of one order. A record that cannot be read is skipped and reported to `onUnreadable`
   * (its ID when it has a well-formed one), so it never blocks the others (R53).
   */
  fetchOrderPayments(
    providerOrderId: string,
    onUnreadable?: (ref: string) => void,
  ): Promise<ProviderPayment[]>;
  /**
   * Refunds the provider holds for a payment (R52: adopt an existing refund instead of creating a
   * second one). `unreadable` counts records that could not be read: with any, absence is unproven.
   */
  listRefunds(
    providerPaymentId: string,
  ): Promise<{ refunds: ProviderRefund[]; unreadable: number }>;
  fetchPayment(providerPaymentId: string): Promise<ProviderPayment>;
  /** Captures an authorized payment (when auto-capture is not in effect, [VERIFY]). */
  capturePayment(providerPaymentId: string, amountPaise: bigint): Promise<ProviderPayment>;
  /** Refunds part or all of a captured payment; `refundRef` is our refund ID (idempotency). */
  createRefund(input: {
    providerPaymentId: string;
    amountPaise: bigint;
    refundRef: string;
  }): Promise<ProviderRefund>;
  /**
   * Current state of one refund (6d): lets the refund sweeper finish refunds when no webhook can
   * arrive (no public tunnel) or a webhook was lost.
   */
  fetchRefund(providerPaymentId: string, providerRefundId: string): Promise<ProviderRefund>;
  checkoutConfig(providerOrderId: string, amountPaise: bigint): CheckoutConfig;
}

/** Provider call failed; `retryable` tells the caller whether trying again can help. */
export class PaymentsProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'PaymentsProviderError';
  }
}

/**
 * Structural checks: bundlers (Next.js) can load this package more than once, so `instanceof`
 * across bundles is unreliable (found in 5e E2E). Use these guards instead.
 */
export function isPaymentsProviderError(err: unknown): err is PaymentsProviderError {
  return (
    err instanceof Error &&
    err.name === 'PaymentsProviderError' &&
    typeof (err as { retryable?: unknown }).retryable === 'boolean'
  );
}

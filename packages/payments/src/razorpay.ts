import { z } from 'zod';
import { parsePaymentEntity } from './razorpay-webhook';
import {
  PaymentsProviderError,
  type CheckoutConfig,
  type PaymentsProvider,
  type ProviderPayment,
  type ProviderRefund,
} from './types';

/**
 * Razorpay REST adapter (D-007). Test mode only until live payments are approved (PLAT-004):
 * the constructor refuses a key that is not a test key unless `live` is set, and config refuses
 * `razorpay-live` outside production with LIVE_PAYMENTS_ENABLED.
 *
 * Endpoints and fields (`POST /v1/orders`, `GET /v1/orders/:id/payments`, `GET /v1/payments/:id`,
 * `POST /v1/payments/:id/capture`, `POST /v1/payments/:id/refund`) follow the Razorpay API
 * reference (PROVIDER_FACTS P1, P5) [VERIFY request and response fields in test mode]. Calls time
 * out after 10 s; 5xx, 429 and network errors are retryable, other 4xx are not.
 */

export interface RazorpayOptions {
  keyId: string;
  keySecret: string;
  live?: boolean;
  fetch?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
}

const refundEntity = z.object({
  id: z.string().regex(/^[A-Za-z0-9_]{3,64}$/),
  payment_id: z.string().regex(/^[A-Za-z0-9_]{3,64}$/),
  amount: z.number().int().nonnegative(),
  status: z.enum(['pending', 'processed', 'failed']),
  receipt: z.string().nullable().optional(),
});

export class RazorpayProvider implements PaymentsProvider {
  readonly name;
  readonly testMode: boolean;
  private readonly fetchFn: typeof fetch;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly auth: string;

  constructor(private readonly opts: RazorpayOptions) {
    const isTestKey = /^rzp_test_[A-Za-z0-9]+$/.test(opts.keyId);
    if (!opts.live && !isTestKey) {
      throw new Error(
        'Razorpay test mode needs a test key (rzp_test_…); live keys are approval-gated',
      );
    }
    if (opts.live && isTestKey) throw new Error('Razorpay live mode needs a live key');
    if (!opts.keySecret) throw new Error('Razorpay key secret is missing');
    this.name = opts.live ? ('razorpay-live' as const) : ('razorpay-test' as const);
    this.testMode = !opts.live;
    this.fetchFn = opts.fetch ?? fetch;
    this.baseUrl = opts.baseUrl ?? 'https://api.razorpay.com/v1';
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.auth = `Basic ${Buffer.from(`${opts.keyId}:${opts.keySecret}`).toString('base64')}`;
  }

  private async call(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers: {
          ...extraHeaders,
          authorization: this.auth,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new PaymentsProviderError(`Razorpay ${method} ${path.split('/')[1]} unreachable`, true);
    }
    if (!res.ok) {
      // 409: an idempotent request with the same key is still being processed (retry later).
      const retryable = res.status >= 500 || res.status === 429 || res.status === 409;
      // Error bodies are not logged or stored: they can echo request data.
      throw new PaymentsProviderError(
        `Razorpay ${method} ${path.split('/')[1]} failed (${res.status})`,
        retryable,
        res.status,
      );
    }
    return res.json();
  }

  /**
   * Read-only credential check (6d): lists at most one order. Proves the key pair works in the
   * expected mode without creating anything.
   */
  async ping(): Promise<{ ok: true }> {
    z.object({ entity: z.literal('collection'), items: z.array(z.unknown()) }).parse(
      await this.call('GET', '/orders?count=1'),
    );
    return { ok: true };
  }

  /** Order status as Razorpay reports it (6d reconciliation checks). */
  async fetchOrder(providerOrderId: string) {
    const r = z
      .object({
        id: z.string().regex(/^order_[A-Za-z0-9]+$/),
        amount: z.number().int().nonnegative(),
        amount_paid: z.number().int().nonnegative(),
        currency: z.string().length(3),
        receipt: z.string().nullable().optional(),
        status: z.enum(['created', 'attempted', 'paid']),
      })
      .parse(await this.call('GET', `/orders/${encodeURIComponent(providerOrderId)}`));
    return {
      providerOrderId: r.id,
      amountPaise: BigInt(r.amount),
      amountPaidPaise: BigInt(r.amount_paid),
      currency: r.currency,
      receipt: r.receipt ?? null,
      status: r.status,
    };
  }

  async createOrder(input: {
    amountPaise: bigint;
    receipt: string;
    notes: Record<string, string>;
  }) {
    if (input.amountPaise <= 0n || input.amountPaise > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new PaymentsProviderError('order amount out of range', false);
    }
    const r = z.object({ id: z.string().regex(/^order_[A-Za-z0-9]+$/) }).parse(
      await this.call('POST', '/orders', {
        amount: Number(input.amountPaise),
        currency: 'INR',
        receipt: input.receipt,
        notes: input.notes,
      }),
    );
    return { providerOrderId: r.id };
  }

  async fetchOrderPayments(
    providerOrderId: string,
    onUnreadable?: (ref: string) => void,
  ): Promise<ProviderPayment[]> {
    const r = z
      .object({ items: z.array(z.unknown()) })
      .parse(await this.call('GET', `/orders/${encodeURIComponent(providerOrderId)}/payments`));
    const out: ProviderPayment[] = [];
    for (const item of r.items) {
      try {
        out.push(parsePaymentEntity(item));
      } catch {
        const id = (item as { id?: unknown } | null)?.id;
        onUnreadable?.(typeof id === 'string' && /^[A-Za-z0-9_]{3,64}$/.test(id) ? id : 'unknown');
      }
    }
    return out;
  }

  /** `GET /v1/payments/:id/refunds` (verified 08-12-2026): up to 100, newest first. */
  async listRefunds(providerPaymentId: string) {
    const r = z
      .object({ items: z.array(z.unknown()) })
      .parse(
        await this.call(
          'GET',
          `/payments/${encodeURIComponent(providerPaymentId)}/refunds?count=100`,
        ),
      );
    const refunds: ProviderRefund[] = [];
    let unreadable = 0;
    for (const item of r.items) {
      const p = refundEntity.safeParse(item);
      if (!p.success) {
        unreadable++;
        continue;
      }
      refunds.push({
        providerRefundId: p.data.id,
        providerPaymentId: p.data.payment_id,
        amountPaise: BigInt(p.data.amount),
        status: p.data.status,
        ...(p.data.receipt ? { refundRef: p.data.receipt } : {}),
      });
    }
    // A full page may hide older refunds: absence cannot be proven from it.
    if (r.items.length >= 100) unreadable++;
    return { refunds, unreadable };
  }

  async fetchPayment(providerPaymentId: string): Promise<ProviderPayment> {
    return parsePaymentEntity(
      await this.call('GET', `/payments/${encodeURIComponent(providerPaymentId)}`),
    );
  }

  async capturePayment(providerPaymentId: string, amountPaise: bigint): Promise<ProviderPayment> {
    return parsePaymentEntity(
      await this.call('POST', `/payments/${encodeURIComponent(providerPaymentId)}/capture`, {
        amount: Number(amountPaise),
        currency: 'INR',
      }),
    );
  }

  async createRefund(input: {
    providerPaymentId: string;
    amountPaise: bigint;
    refundRef: string;
  }): Promise<ProviderRefund> {
    // 6d (verified 04-12-2026, Razorpay "Create a Normal Refund"): `X-Refund-Idempotency` (10+
    // letters, digits, - or _) makes a retry with the same body return the original refund
    // instead of a duplicate-receipt error. Our refund ID is the key.
    if (!/^[A-Za-z0-9_-]{10,64}$/.test(input.refundRef)) {
      throw new PaymentsProviderError('refund reference is not a valid idempotency key', false);
    }
    const r = refundEntity.parse(
      await this.call(
        'POST',
        `/payments/${encodeURIComponent(input.providerPaymentId)}/refund`,
        {
          amount: Number(input.amountPaise),
          speed: 'normal',
          receipt: input.refundRef,
          notes: { refund_ref: input.refundRef },
        },
        { 'X-Refund-Idempotency': input.refundRef },
      ),
    );
    return {
      providerRefundId: r.id,
      providerPaymentId: r.payment_id,
      amountPaise: BigInt(r.amount),
      status: r.status,
      refundRef: input.refundRef,
    };
  }

  /** `GET /v1/payments/:payment_id/refunds/:refund_id` (verified 04-12-2026). */
  async fetchRefund(providerPaymentId: string, providerRefundId: string): Promise<ProviderRefund> {
    const r = refundEntity.parse(
      await this.call(
        'GET',
        `/payments/${encodeURIComponent(providerPaymentId)}/refunds/${encodeURIComponent(providerRefundId)}`,
      ),
    );
    return {
      providerRefundId: r.id,
      providerPaymentId: r.payment_id,
      amountPaise: BigInt(r.amount),
      status: r.status,
      ...(r.receipt ? { refundRef: r.receipt } : {}),
    };
  }

  checkoutConfig(providerOrderId: string, amountPaise: bigint): CheckoutConfig {
    return {
      kind: 'razorpay',
      keyId: this.opts.keyId,
      providerOrderId,
      amountPaise: amountPaise.toString(),
      currency: 'INR',
      testMode: this.testMode,
    };
  }
}

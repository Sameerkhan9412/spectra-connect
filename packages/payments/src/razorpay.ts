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

  private async call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers: {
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
      const retryable = res.status >= 500 || res.status === 429;
      // Error bodies are not logged or stored: they can echo request data.
      throw new PaymentsProviderError(
        `Razorpay ${method} ${path.split('/')[1]} failed (${res.status})`,
        retryable,
        res.status,
      );
    }
    return res.json();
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

  async fetchOrderPayments(providerOrderId: string): Promise<ProviderPayment[]> {
    const r = z
      .object({ items: z.array(z.unknown()) })
      .parse(await this.call('GET', `/orders/${encodeURIComponent(providerOrderId)}/payments`));
    return r.items.map(parsePaymentEntity);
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
    const r = refundEntity.parse(
      await this.call('POST', `/payments/${encodeURIComponent(input.providerPaymentId)}/refund`, {
        amount: Number(input.amountPaise),
        receipt: input.refundRef,
        notes: { refund_ref: input.refundRef },
      }),
    );
    return {
      providerRefundId: r.id,
      providerPaymentId: r.payment_id,
      amountPaise: BigInt(r.amount),
      status: r.status,
      refundRef: input.refundRef,
    };
  }

  checkoutConfig(providerOrderId: string, amountPaise: bigint): CheckoutConfig {
    return {
      kind: 'razorpay',
      keyId: this.opts.keyId,
      providerOrderId,
      amountPaise: amountPaise.toString(),
      currency: 'INR',
    };
  }
}

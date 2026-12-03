import { ingestPaymentWebhook, PAYMENT_WEBHOOK_MAX_BYTES } from '@spectra/core';
import { createFixedWindowLimiter } from '@/lib/ip-rate-limit';
import { readLimited } from '@/lib/read-limited';
import { getRuntime } from '@/server/runtime';

export const dynamic = 'force-dynamic';

const limiter = createFixedWindowLimiter(600, 60_000);

const text = (body: string, status: number) =>
  new Response(body, {
    status,
    headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' },
  });

/**
 * Payment webhooks (BILL-011/012, PROVIDER_FACTS P3): verify `X-Razorpay-Signature` on the raw
 * bytes, store once per `x-razorpay-event-id`, acknowledge within the provider's 5 s budget.
 * Crediting happens in the worker, only after checks against our own order records.
 */
export async function POST(req: Request): Promise<Response> {
  const rt = await getRuntime();
  const ip =
    rt.ipHeaders
      .map((h) => req.headers.get(h)?.split(',')[0]?.trim())
      .find((v): v is string => Boolean(v)) ?? 'unknown';
  if (!limiter.take(ip)) return text('Too many requests', 429);
  const raw = await readLimited(req, PAYMENT_WEBHOOK_MAX_BYTES);
  if (!raw) return text('Payload too large', 413);
  try {
    const result = await ingestPaymentWebhook(
      rt.billing,
      raw,
      req.headers.get('x-razorpay-signature'),
      req.headers.get('x-razorpay-event-id'),
    );
    if (result.status === 'rejected') {
      rt.log.warn({ reason: result.reason, bytes: raw.length }, 'payment webhook rejected');
      if (result.reason === 'too_large') return text('Payload too large', 413);
      return text(
        result.reason === 'event_id' ? 'Bad request' : 'Unauthorized',
        result.reason === 'event_id' ? 400 : 401,
      );
    }
    return text('OK', 200);
  } catch (err) {
    rt.log.error({ err }, 'payment webhook persistence failed');
    return text('Temporarily unavailable', 503);
  }
}

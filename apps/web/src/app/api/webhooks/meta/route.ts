import { ingestMetaWebhook, META_MAX_BODY_BYTES } from '@spectra/core';
import { verifyMetaChallenge } from '@spectra/whatsapp';
import { getRuntime } from '@/server/runtime';

export const dynamic = 'force-dynamic';

const text = (body: string, status: number) =>
  new Response(body, {
    status,
    headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' },
  });

/** WA-006 GET handshake: echo `hub.challenge` only for the configured verify token. */
export async function GET(req: Request): Promise<Response> {
  const rt = await getRuntime();
  const challenge = verifyMetaChallenge(new URL(req.url).searchParams, rt.webhookVerifyToken);
  return challenge ? text(challenge, 200) : text('Forbidden', 403);
}

/** Reads at most `limit` bytes; returns null when the body is larger (SEC-011). */
async function readLimited(req: Request, limit: number): Promise<Buffer | null> {
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > limit) return null;
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * WA-006/007, NFR-004: verify the signature on the raw bytes, persist, acknowledge. Processing
 * happens in the worker. A bad signature gets 401 with no processing; nothing is echoed back.
 */
export async function POST(req: Request): Promise<Response> {
  const rt = await getRuntime();
  const raw = await readLimited(req, META_MAX_BODY_BYTES);
  if (!raw) return text('Payload too large', 413);
  try {
    const result = await ingestMetaWebhook(
      rt.whatsapp,
      raw,
      req.headers.get('x-hub-signature-256'),
    );
    if (result.status === 'rejected') {
      rt.log.warn({ reason: result.reason, bytes: raw.length }, 'webhook rejected');
      return text(
        result.reason === 'too_large' ? 'Payload too large' : 'Unauthorized',
        result.reason === 'too_large' ? 413 : 401,
      );
    }
    return text('OK', 200);
  } catch (err) {
    // Not acknowledged: the provider retries (M13), and dedup makes the retry safe.
    rt.log.error({ err }, 'webhook persistence failed');
    return text('Temporarily unavailable', 503);
  }
}

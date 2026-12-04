import { randomUUID } from 'node:crypto';
import { acquireSlot, eventsSince, releaseSlot, renewSlot, runWithContext } from '@spectra/core';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const POLL_MS = 1000;
const REVALIDATE_MS = 30_000;
const HEARTBEAT_MS = 25_000;
const MAX_STREAM_MS = 15 * 60_000;
/**
 * 5g-S05: open streams per user, shared by all web processes (6c, D-074): each stream holds a
 * MongoDB slot lease, renewed while it runs; a crashed process's slots expire after the lease.
 */
const MAX_STREAMS_PER_USER = 3;
const SLOT_LEASE_MS = 90_000;
const SLOT_RENEW_MS = 30_000;

/**
 * Inbox realtime stream (ADR-005, INBOX-002, LLD §11): Server-Sent Events. Opened only after the
 * session, organization and inbox permission are verified; re-validated every 30 s (a revoked
 * session or lost permission closes the stream). Events carry IDs only; the client refetches
 * through authorized actions. Until Redis pub/sub exists, events are read from MongoDB every
 * second (org-scoped by the tenant guard; no Redis, D-074). Clients reconnect with Last-Event-ID.
 */
export async function GET(req: Request): Promise<Response> {
  const first = await getRequestContext();
  if (first.kind === 'anonymous') return new Response('Sign in required', { status: 401 });
  if (first.kind !== 'ready') return new Response('Not found', { status: 404 });
  const rt = await getRuntime();
  try {
    await runWithContext(first.ctx, () => eventsSince(rt.inbox, null));
  } catch {
    return new Response('Forbidden', { status: 403 });
  }
  const userId = first.session.userId;
  const lease = await acquireSlot(
    rt.limits,
    `sse:${userId}`,
    MAX_STREAMS_PER_USER,
    SLOT_LEASE_MS,
    randomUUID(),
    new Date(),
  );
  if (!lease) return new Response('Too many open streams', { status: 429 });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseSlot(rt.limits, lease).catch(() => undefined); // otherwise the lease expires
  };
  const lastEventId = req.headers.get('last-event-id');
  let cursor: string | null =
    lastEventId && /^[0-9a-f]{24}$/.test(lastEventId) ? lastEventId : null;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const started = Date.now();
      let lastCheck = Date.now();
      let lastBeat = Date.now();
      let lastRenew = Date.now();
      let ctx = first.ctx;
      let closed = false;
      req.signal.addEventListener('abort', () => {
        closed = true;
      });
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          closed = true;
        }
      };
      send('retry: 3000\n\n');
      while (!closed && Date.now() - started < MAX_STREAM_MS) {
        try {
          if (Date.now() - lastCheck > REVALIDATE_MS) {
            lastCheck = Date.now();
            const again = await getRequestContext({ touch: false });
            if (again.kind !== 'ready') break;
            ctx = again.ctx;
          }
          const events = await runWithContext(ctx, () => eventsSince(rt.inbox, cursor));
          for (const e of events) {
            cursor = e.id;
            send(
              `id: ${e.id}\nevent: inbox\ndata: ${JSON.stringify({ kind: e.kind, conversationId: e.conversationId })}\n\n`,
            );
          }
          if (Date.now() - lastRenew > SLOT_RENEW_MS) {
            lastRenew = Date.now();
            if (!(await renewSlot(rt.limits, lease, SLOT_LEASE_MS, new Date()))) break;
          }
          if (Date.now() - lastBeat > HEARTBEAT_MS) {
            lastBeat = Date.now();
            send(': ping\n\n');
          }
        } catch {
          break; // permission lost or runtime error: the client reconnects and is re-checked
        }
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
      release();
      try {
        controller.close();
      } catch {
        // already closed
      }
    },
    cancel() {
      release();
    },
  });
  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  });
}

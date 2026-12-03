import { eventsSince, runWithContext } from '@spectra/core';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const POLL_MS = 1000;
const REVALIDATE_MS = 30_000;
const HEARTBEAT_MS = 25_000;
const MAX_STREAM_MS = 15 * 60_000;
/** 5g-S05: open streams per user in this process (shared limits arrive with Redis). */
const MAX_STREAMS_PER_USER = 3;
const openStreams = new Map<string, number>();

/**
 * Inbox realtime stream (ADR-005, INBOX-002, LLD §11): Server-Sent Events. Opened only after the
 * session, organization and inbox permission are verified; re-validated every 30 s (a revoked
 * session or lost permission closes the stream). Events carry IDs only; the client refetches
 * through authorized actions. Until Redis pub/sub exists, events are read from MongoDB every
 * second (org-scoped by the tenant guard). Clients reconnect with Last-Event-ID.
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
  const open = openStreams.get(userId) ?? 0;
  if (open >= MAX_STREAMS_PER_USER) return new Response('Too many open streams', { status: 429 });
  openStreams.set(userId, open + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const n = (openStreams.get(userId) ?? 1) - 1;
    if (n <= 0) openStreams.delete(userId);
    else openStreams.set(userId, n);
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

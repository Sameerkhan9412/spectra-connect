import { campaignExportStream, runWithContext } from '@spectra/core';
import { AppError } from '@spectra/shared-types';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const STATUS: Partial<Record<string, number>> = {
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  MFA_REQUIRED: 403,
};

/** 5i-S10: at most 10 exports per user per minute (per process until Redis rate limits). */
const WINDOW_MS = 60_000;
const LIMIT = 10;
const recent = new Map<string, number[]>();
function allow(userId: string, now: number) {
  const list = (recent.get(userId) ?? []).filter((t) => now - t < WINDOW_MS);
  if (list.length >= LIMIT) return false;
  list.push(now);
  recent.set(userId, list);
  return true;
}

/** REPORT-002: campaign report CSV (permissioned, tenant-scoped, audited, injection-safe). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const r = await getRequestContext();
  if (r.kind === 'anonymous') return new Response('Sign in required', { status: 401 });
  if (r.kind !== 'ready') return new Response('Not found', { status: 404 });
  if (!allow(r.session.userId, Date.now())) {
    return new Response('Too many exports. Try again in a minute.', { status: 429 });
  }
  const { id } = await params;
  const rt = await getRuntime();
  try {
    // Checks, lookup and audit run before the response starts; rows then stream (6a).
    const out = await runWithContext(r.ctx, () => campaignExportStream(rt.campaigns, id));
    const encoder = new TextEncoder();
    const LF = String.fromCharCode(10);
    let streamed = -1; // the header line is not a row
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          // Every pull runs in the request context, so the tenant guard still scopes each query.
          const next = await runWithContext(r.ctx, () => out.chunks.next());
          if (next.done) {
            // 6a-B06: the audit holds the planned count; the log records what was delivered.
            rt.log.info({ rowsPlanned: out.rows, rowsStreamed: streamed }, 'campaign export done');
            controller.close();
          } else {
            streamed += next.value.split(LF).length - 1;
            controller.enqueue(encoder.encode(next.value));
          }
        } catch (err) {
          rt.log.error({ err, rowsStreamed: streamed }, 'campaign export stream failed');
          controller.error(new Error('export failed'));
        }
      },
      async cancel() {
        rt.log.warn({ rowsPlanned: out.rows, rowsStreamed: streamed }, 'campaign export aborted');
        await out.chunks.return(undefined);
      },
    });
    return new Response(body, {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${out.filename}"`,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  } catch (err) {
    if (err instanceof AppError)
      return new Response(err.message, { status: STATUS[err.code] ?? 400 });
    rt.log.error({ err }, 'campaign export failed');
    return new Response('Something went wrong', { status: 500 });
  }
}

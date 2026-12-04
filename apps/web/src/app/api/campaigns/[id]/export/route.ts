import { campaignExportStream, runWithContext, takeShared } from '@spectra/core';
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

/**
 * 5i-S10 / SEC-004 (6c-S08): at most 10 exports per user per minute and 10 per organization per
 * hour, shared by all web processes (MongoDB counters, ADR-015).
 */
async function allow(
  rt: Awaited<ReturnType<typeof getRuntime>>,
  userId: string,
  orgId: string,
  now: Date,
) {
  const user = await takeShared(rt.limits, `export:u:${userId}`, 10, 60_000, now);
  if (!user.allowed) return false;
  const org = await takeShared(rt.limits, `export:o:${orgId}`, 10, 3_600_000, now);
  return org.allowed;
}

/** REPORT-002: campaign report CSV (permissioned, tenant-scoped, audited, injection-safe). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const r = await getRequestContext();
  if (r.kind === 'anonymous') return new Response('Sign in required', { status: 401 });
  if (r.kind !== 'ready') return new Response('Not found', { status: 404 });
  const rt = await getRuntime();
  const orgId = r.ctx.tenant?.organizationId.toString() ?? 'none';
  if (!(await allow(rt, r.session.userId, orgId, new Date()))) {
    return new Response('Too many exports. Try again later.', { status: 429 });
  }
  const { id } = await params;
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

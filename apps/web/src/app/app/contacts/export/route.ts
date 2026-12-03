import { exportContactsCsv, runWithContext } from '@spectra/core';
import { AppError } from '@spectra/shared-types';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';

export const dynamic = 'force-dynamic';

/**
 * CRM-012: permissioned, tenant-scoped, audited CSV export (formula cells neutralised, CRM-004).
 * Synchronous for now (≤ quota-sized data); the async job with an expiring link arrives with
 * the worker queues (5d).
 */
export async function GET(): Promise<Response> {
  const r = await getRequestContext();
  if (r.kind === 'anonymous') return new Response('Sign in required', { status: 401 });
  if (r.kind !== 'ready') return new Response('Not found', { status: 404 });
  const rt = await getRuntime();
  try {
    const csv = await runWithContext(r.ctx, () => exportContactsCsv(rt.contacts));
    const date = new Date().toISOString().slice(0, 10);
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="contacts-${date}.csv"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    if (err instanceof AppError) return new Response(err.message, { status: err.httpStatus });
    rt.log.error({ err }, 'contact export failed');
    return new Response('Export failed', { status: 500 });
  }
}

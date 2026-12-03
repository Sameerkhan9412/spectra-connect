import { exportLedgerCsv, runWithContext } from '@spectra/core';
import { AppError } from '@spectra/shared-types';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';

export const dynamic = 'force-dynamic';

/** BILL-018: ledger CSV for billing roles (permission re-checked, audited in core). */
export async function GET(req: Request): Promise<Response> {
  const r = await getRequestContext();
  if (r.kind === 'anonymous') return new Response('Sign in required', { status: 401 });
  if (r.kind !== 'ready') return new Response('Not found', { status: 404 });
  const rt = await getRuntime();
  const sp = new URL(req.url).searchParams;
  const filter: Record<string, string> = {};
  for (const k of ['type', 'from', 'to']) {
    const v = sp.get(k);
    if (v) filter[k] = v;
  }
  try {
    const csv = await runWithContext(r.ctx, () => exportLedgerCsv(rt.billing, filter));
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="ledger-${new Date().toISOString().slice(0, 10)}.csv"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    if (err instanceof AppError) return new Response(err.message, { status: err.httpStatus });
    rt.log.error({ err }, 'ledger export failed');
    return new Response('Export failed', { status: 500 });
  }
}

import { getExportDownload, runWithContext } from '@spectra/core';
import { AppError } from '@spectra/shared-types';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';

export const dynamic = 'force-dynamic';

/**
 * CRM-012: download of a prepared export, for the requester only, while the 15-minute link is
 * valid. Permissions are re-checked on every download; downloads are audited.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const r = await getRequestContext();
  if (r.kind === 'anonymous') return new Response('Sign in required', { status: 401 });
  if (r.kind !== 'ready') return new Response('Not found', { status: 404 });
  const { id } = await params;
  const rt = await getRuntime();
  try {
    const file = await runWithContext(r.ctx, () => getExportDownload(rt.contacts, id));
    return new Response(file.csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${file.fileName}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    if (err instanceof AppError) return new Response(err.message, { status: err.httpStatus });
    rt.log.error({ err }, 'export download failed');
    return new Response('Download failed', { status: 500 });
  }
}

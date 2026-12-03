import { readMediaContent, runWithContext } from '@spectra/core';
import { AppError } from '@spectra/shared-types';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const STATUS: Partial<Record<string, number>> = {
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  MFA_REQUIRED: 403,
  UNAUTHENTICATED: 401,
  CONFLICT: 409,
};

/**
 * Authorized media delivery (MEDIA-005, LLD §12): every request is checked (session,
 * organization, permission, file scanned clean) and the bytes are streamed from storage. Storage
 * URLs never reach the browser (Cloudinary signed URLs do not expire, PROVIDER_FACTS C2). The
 * served type comes from our format table; documents always download; the response is
 * sandboxed and never cached by shared caches.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const r = await getRequestContext();
  if (r.kind === 'anonymous') return new Response('Sign in required', { status: 401 });
  if (r.kind !== 'ready') return new Response('Not found', { status: 404 });
  const { id } = await params;
  const rt = await getRuntime();
  let file: Awaited<ReturnType<typeof readMediaContent>>;
  try {
    file = await runWithContext(r.ctx, () => readMediaContent(rt.media, id));
  } catch (err) {
    if (err instanceof AppError)
      return new Response(err.message, { status: STATUS[err.code] ?? 400 });
    rt.log.error({ err }, 'media content failed');
    return new Response('Something went wrong', { status: 502 });
  }
  const download =
    file.kind === 'document' || new URL(req.url).searchParams.get('download') === '1';
  const safeName = file.filename.replace(/[^\w.\- ]/g, '_');
  return new Response(new Uint8Array(file.data), {
    headers: {
      'content-type': file.mime,
      'content-length': String(file.data.length),
      'content-disposition': `${download ? 'attachment' : 'inline'}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'cross-origin-resource-policy': 'same-origin',
      'cache-control': 'private, no-store',
      'referrer-policy': 'no-referrer',
    },
  });
}

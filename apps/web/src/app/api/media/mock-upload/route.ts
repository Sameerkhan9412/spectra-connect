import { MOCK_MAX_BYTES } from '@spectra/media';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Mock media storage upload endpoint (development and test only; MEDIA_STORAGE=mock). It plays
 * Cloudinary's part: the browser posts the signed fields and the file; the signature, its age,
 * the public ID and the allowed formats (checked against the real content) are verified. Like
 * the real flow, the upload does not create the asset; the server confirms it afterwards.
 */
export async function POST(req: Request): Promise<Response> {
  const rt = await getRuntime();
  if (!rt.mockMedia) return new Response('Not found', { status: 404 });
  const r = await getRequestContext();
  if (r.kind !== 'ready') return new Response('Sign in required', { status: 401 });
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (!declared || declared > MOCK_MAX_BYTES + 64 * 1024) {
    return Response.json({ ok: false, reason: 'size' }, { status: 413 });
  }
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return Response.json({ ok: false, reason: 'form' }, { status: 400 });
  }
  const fields: Record<string, string> = {};
  let file: File | null = null;
  for (const [k, v] of form.entries()) {
    if (k === 'file' && typeof v !== 'string') file = v;
    else if (typeof v === 'string' && k.length <= 40) fields[k] = v.slice(0, 500);
  }
  if (!file) return Response.json({ ok: false, reason: 'file' }, { status: 400 });
  if (file.size > MOCK_MAX_BYTES)
    return Response.json({ ok: false, reason: 'size' }, { status: 413 });
  const result = await rt.mockMedia.acceptUpload(fields, Buffer.from(await file.arrayBuffer()));
  return Response.json(result, { status: result.ok ? 200 : 400 });
}

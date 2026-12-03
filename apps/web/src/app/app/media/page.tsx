import { decide, listMedia, runWithContext } from '@spectra/core';
import { redirect } from 'next/navigation';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';
import { MediaClient } from './media-client';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Media' };

/** UX 5.8 media library (MEDIA-001…011). */
export default async function MediaPage() {
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  const role = r.ctx.tenant!.role;
  if (decide(role, 'media.view').kind === 'deny') redirect('/app');
  const rt = await getRuntime();
  const initial = await runWithContext(r.ctx, () => listMedia(rt.media, {}));
  return <MediaClient initial={initial} />;
}

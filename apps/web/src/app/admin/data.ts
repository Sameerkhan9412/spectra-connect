import 'server-only';
import { runWithContext } from '@spectra/core';
import { notFound } from 'next/navigation';
import { getRuntime } from '@/server/runtime';
import { getAdminContext } from '@/server/session';

/** Runs an admin read as the signed-in platform admin (404 for anyone else). */
export async function adminRead<T>(
  fn: (rt: Awaited<ReturnType<typeof getRuntime>>) => Promise<T>,
): Promise<T> {
  const r = await getAdminContext();
  if (r.kind !== 'ready') notFound();
  const rt = await getRuntime();
  return runWithContext(r.ctx, () => fn(rt));
}

export const when = (iso: string | null) =>
  iso
    ? new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(new Date(iso))
    : '—';

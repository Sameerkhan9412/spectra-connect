'use server';

import { markAllNotificationsRead, markNotificationRead, runWithContext } from '@spectra/core';
import { AppError } from '@spectra/shared-types';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { getRuntime } from './runtime';
import { getRequestContext } from './session';

/** NOTIF-002: open a notification (marks it read, then follows its app-relative link). */
export async function openNotificationAction(fd: FormData) {
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/login');
  const id = fd.get('id');
  const rt = await getRuntime();
  let link = '/app/notifications';
  try {
    const out = await runWithContext(r.ctx, () =>
      markNotificationRead(rt.notify, typeof id === 'string' ? id : ''),
    );
    link = out.link;
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
  }
  revalidatePath('/app', 'layout');
  redirect(link);
}

export async function markAllReadAction() {
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/login');
  const rt = await getRuntime();
  await runWithContext(r.ctx, () => markAllNotificationsRead(rt.notify));
  revalidatePath('/app', 'layout');
}

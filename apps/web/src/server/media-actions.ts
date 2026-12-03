'use server';

import {
  confirmUpload,
  createUploadIntent,
  deleteMedia,
  listMedia,
  mediaStatus,
  runWithContext,
  type MediaView,
} from '@spectra/core';
import { AppError } from '@spectra/shared-types';
import { getRuntime } from './runtime';
import { getRequestContext } from './session';

/** Media server actions (MEDIA-*). All checks happen in @spectra/core. */

type Result<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

async function attempt<T>(
  fn: (rt: Awaited<ReturnType<typeof getRuntime>>) => Promise<T>,
): Promise<Result<T>> {
  try {
    const r = await getRequestContext();
    if (r.kind !== 'ready') throw new AppError('UNAUTHENTICATED', 'Please sign in again');
    const rt = await getRuntime();
    return { ok: true, value: await runWithContext(r.ctx, () => fn(rt)) };
  } catch (err) {
    if (err instanceof AppError && err.code !== 'INTERNAL')
      return { ok: false, code: err.code, message: err.message };
    (await getRuntime()).log.error({ err }, 'media action failed');
    return { ok: false, code: 'INTERNAL', message: 'Something went wrong. Please try again.' };
  }
}

export type MediaList = Awaited<ReturnType<typeof listMedia>>;
export type UploadIntent = Awaited<ReturnType<typeof createUploadIntent>>;

export async function listMediaAction(filter: unknown): Promise<Result<MediaList>> {
  return attempt((rt) => listMedia(rt.media, filter));
}

export async function uploadIntentAction(input: unknown): Promise<Result<UploadIntent>> {
  return attempt((rt) => createUploadIntent(rt.media, input));
}

export async function confirmUploadAction(assetId: string): Promise<Result<MediaView>> {
  return attempt((rt) => confirmUpload(rt.media, typeof assetId === 'string' ? assetId : ''));
}

export async function mediaStatusAction(assetId: string): Promise<Result<MediaView>> {
  return attempt((rt) => mediaStatus(rt.media, typeof assetId === 'string' ? assetId : ''));
}

export async function deleteMediaAction(assetId: string) {
  return attempt((rt) => deleteMedia(rt.media, typeof assetId === 'string' ? assetId : ''));
}

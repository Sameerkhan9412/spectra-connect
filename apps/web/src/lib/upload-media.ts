'use client';

import { confirmUploadAction, mediaStatusAction, uploadIntentAction } from '@/server/media-actions';

/**
 * Browser side of the upload flow (MEDIA-001/002): ask the server for a signed intent, post the
 * file straight to storage with progress, then ask the server to confirm what arrived. Checks
 * here are only for quick feedback; the server and the scanner decide.
 */
export const CLIENT_RULES = {
  library: {
    exts: ['jpg', 'jpeg', 'png', 'mp4', '3gp', 'pdf'],
    accept: '.jpg,.jpeg,.png,.mp4,.3gp,.pdf',
  },
  attachment: {
    exts: [
      'jpg',
      'jpeg',
      'png',
      'webp',
      'mp4',
      '3gp',
      'mp3',
      'm4a',
      'ogg',
      'aac',
      'amr',
      'pdf',
      'docx',
      'xlsx',
      'pptx',
      'doc',
      'xls',
      'ppt',
    ],
    accept:
      '.jpg,.jpeg,.png,.webp,.mp4,.3gp,.mp3,.m4a,.ogg,.aac,.amr,.pdf,.docx,.xlsx,.pptx,.doc,.xls,.ppt',
  },
} as const;

const MB = 1024 * 1024;
function limitFor(ext: string) {
  if (['jpg', 'jpeg', 'png', 'webp'].includes(ext))
    return { max: 5 * MB, label: 'Images can be up to 5 MB' };
  if (['mp4', '3gp', 'mp3', 'm4a', 'ogg', 'aac', 'amr'].includes(ext))
    return { max: 16 * MB, label: 'Audio and video can be up to 16 MB' };
  return { max: 100 * MB, label: 'Documents can be up to 100 MB' };
}

export function precheck(file: File, category: 'library' | 'attachment'): string | null {
  const ext = /\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase() ?? '';
  if (!(CLIENT_RULES[category].exts as readonly string[]).includes(ext)) {
    return category === 'library'
      ? 'Use a JPG or PNG image, an MP4 or 3GP video, or a PDF document.'
      : 'This file type is not supported.';
  }
  if (file.size === 0) return 'This file is empty.';
  const l = limitFor(ext);
  if (file.size > l.max) return `${l.label}.`;
  return null;
}

function post(url: string, form: FormData, onProgress: (pct: number) => void): Promise<boolean> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => resolve(xhr.status >= 200 && xhr.status < 300);
    xhr.onerror = () => resolve(false);
    xhr.send(form);
  });
}

export type UploadOutcome =
  { ok: true; assetId: string; status: string } | { ok: false; message: string };

export async function uploadMedia(
  file: File,
  category: 'library' | 'attachment',
  onProgress: (pct: number) => void,
): Promise<UploadOutcome> {
  const pre = precheck(file, category);
  if (pre) return { ok: false, message: pre };
  const intent = await uploadIntentAction({ category, filename: file.name, bytes: file.size });
  if (!intent.ok) return { ok: false, message: intent.message };
  const form = new FormData();
  for (const [k, v] of Object.entries(intent.value.fields)) form.append(k, v);
  form.append('file', file);
  const sent = await post(intent.value.uploadUrl, form, onProgress);
  if (!sent)
    return { ok: false, message: 'The upload failed or the file type does not match its content.' };
  const done = await confirmUploadAction(intent.value.assetId);
  if (!done.ok) return { ok: false, message: done.message };
  return { ok: true, assetId: intent.value.assetId, status: done.value.status };
}

/** Waits (up to ~60 s) for the scan verdict. */
export async function waitForScan(
  assetId: string,
): Promise<{ status: string; reason: string | null }> {
  for (let i = 0; i < 60; i++) {
    const r = await mediaStatusAction(assetId);
    if (r.ok && r.value.status !== 'quarantined' && r.value.status !== 'pending_upload') {
      return { status: r.value.status, reason: r.value.rejectReason };
    }
    await new Promise((res) => setTimeout(res, 1000));
  }
  return { status: 'quarantined', reason: null };
}

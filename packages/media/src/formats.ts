import type { ResourceType } from './types';

/**
 * Accepted file formats (MEDIA-003). The extension is what the user declares; `sniff` is what
 * the bytes must actually be; `mime` is what we serve (never the browser's declared type).
 * WhatsApp per-kind limits (PROVIDER_FACTS M16): images 5 MB, audio/video 16 MB, documents 100 MB.
 */
export type MediaKind = 'image' | 'video' | 'audio' | 'document';

export interface FormatInfo {
  ext: string;
  kind: MediaKind;
  sniff: string;
  mime: string;
  resourceType: ResourceType;
}

const f = (
  ext: string,
  kind: MediaKind,
  sniff: string,
  mime: string,
  resourceType: ResourceType,
): FormatInfo => ({
  ext,
  kind,
  sniff,
  mime,
  resourceType,
});

export const FORMATS: Readonly<Record<string, FormatInfo>> = Object.freeze({
  jpg: f('jpg', 'image', 'jpg', 'image/jpeg', 'image'),
  png: f('png', 'image', 'png', 'image/png', 'image'),
  webp: f('webp', 'image', 'webp', 'image/webp', 'image'),
  mp4: f('mp4', 'video', 'mp4', 'video/mp4', 'video'),
  '3gp': f('3gp', 'video', '3gp', 'video/3gpp', 'video'),
  mp3: f('mp3', 'audio', 'mp3', 'audio/mpeg', 'video'),
  m4a: f('m4a', 'audio', 'm4a', 'audio/mp4', 'video'),
  ogg: f('ogg', 'audio', 'ogg', 'audio/ogg', 'video'),
  aac: f('aac', 'audio', 'aac', 'audio/aac', 'video'),
  amr: f('amr', 'audio', 'amr', 'audio/amr', 'video'),
  pdf: f('pdf', 'document', 'pdf', 'application/pdf', 'raw'),
  docx: f(
    'docx',
    'document',
    'docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'raw',
  ),
  xlsx: f(
    'xlsx',
    'document',
    'xlsx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'raw',
  ),
  pptx: f(
    'pptx',
    'document',
    'pptx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'raw',
  ),
  doc: f('doc', 'document', 'ole', 'application/msword', 'raw'),
  xls: f('xls', 'document', 'ole', 'application/vnd.ms-excel', 'raw'),
  ppt: f('ppt', 'document', 'ole', 'application/vnd.ms-powerpoint', 'raw'),
});

export const KIND_MAX_BYTES: Readonly<Record<MediaKind, number>> = Object.freeze({
  image: 5 * 1024 * 1024,
  video: 16 * 1024 * 1024,
  audio: 16 * 1024 * 1024,
  document: 100 * 1024 * 1024,
});

/** Normalized extension of a file name (`photo.JPEG` → `jpg`), or null. */
export function extOf(filename: string): string | null {
  const m = /\.([a-z0-9]{1,5})$/i.exec(filename.trim());
  if (!m) return null;
  const e = m[1]!.toLowerCase();
  return e === 'jpeg' ? 'jpg' : e;
}

/** Extension for a provider-declared MIME type (inbound media); null when not accepted. */
export function extForMime(mime: string): string | null {
  const m = mime.toLowerCase();
  if (m === 'image/jpg') return 'jpg';
  if (m === 'audio/ogg; codecs=opus' || m === 'audio/opus') return 'ogg';
  for (const info of Object.values(FORMATS)) if (info.mime === m) return info.ext;
  return null;
}

/** Extension for sniffed content when the declared type is unknown (inbound media). */
export function extForSniff(sniff: string): string | null {
  for (const info of Object.values(FORMATS)) if (info.sniff === sniff) return info.ext;
  return null;
}

/** File names are kept for display only: path parts, control and markup characters removed. */
export function sanitizeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const clean = [...base]
    .filter((ch) => {
      const c = ch.charCodeAt(0);
      return c >= 0x20 && c !== 0x7f && !'<>:"|?*'.includes(ch);
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return clean || 'file';
}

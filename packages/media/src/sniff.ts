/**
 * Content sniffing (MEDIA-003): the real file type from its first bytes, never from the name or
 * the browser's declared MIME type. Returns a format name or null when unknown.
 */
export function sniffFormat(data: Buffer): string | null {
  const b = data;
  const at = (i: number, ...bytes: number[]) => bytes.every((x, k) => b[i + k] === x);
  const ascii = (i: number, s: string) => b.subarray(i, i + s.length).toString('latin1') === s;
  if (b.length < 4) return null;
  if (at(0, 0xff, 0xd8, 0xff)) return 'jpg';
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'png';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'webp';
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'gif';
  if (ascii(0, '%PDF-')) return 'pdf';
  if (ascii(4, 'ftyp')) {
    const brand = b.subarray(8, 12).toString('latin1');
    if (brand.startsWith('3gp')) return '3gp';
    if (brand === 'M4A ') return 'm4a';
    return 'mp4';
  }
  if (ascii(0, 'OggS')) return 'ogg';
  if (ascii(0, 'ID3') || at(0, 0xff, 0xfb) || at(0, 0xff, 0xf3) || at(0, 0xff, 0xf2)) return 'mp3';
  if (at(0, 0xff, 0xf1) || at(0, 0xff, 0xf9)) return 'aac';
  if (ascii(0, '#!AMR')) return 'amr';
  if (at(0, 0x50, 0x4b, 0x03, 0x04)) {
    // A zip is only an Office document when it has the OOXML structure; any other zip stays
    // 'zip' and matches no accepted format (6e review A1).
    if (!data.includes('[Content_Types].xml')) return 'zip';
    if (data.includes('word/')) return 'docx';
    if (data.includes('xl/')) return 'xlsx';
    if (data.includes('ppt/')) return 'pptx';
    return 'zip';
  }
  if (at(0, 0xd0, 0xcf, 0x11, 0xe0)) return 'ole'; // legacy doc/xls/ppt
  // SVG and other markup are active content: identified so policies can refuse them.
  const head = b.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<?xml') || head.startsWith('<svg') || head.includes('<svg')) return 'svg';
  if (head.startsWith('<!doctype html') || head.startsWith('<html')) return 'html';
  return null;
}

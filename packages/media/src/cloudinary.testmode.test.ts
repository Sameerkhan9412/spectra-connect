import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { loadCheckEnv } from '../../../scripts/load-local-env.mjs';
import { CloudinaryStorage, parseCloudinaryUrl } from './cloudinary';
import { isMediaProviderError, type ResourceType } from './types';

/**
 * 6e: the adapter against the real Cloudinary **free** account. Runs only through `pnpm test:cloudinary`
 * (SPECTRA_CLOUDINARY_LIVE=1) with CLOUDINARY_URL in the git-ignored `.env.local`; skipped otherwise.
 * Uses synthetic files only, under a throwaway `spectra-dev-test/<run>/` prefix that is deleted at
 * the end. The folder is only a name here: authorization is tested by the application tests.
 */
const enabled = process.env.SPECTRA_CLOUDINARY_LIVE === '1';
if (enabled) loadCheckEnv('dev');

// 1x1 PNG, a minimal one-page PDF and a 0.1 s silent WAV: all generated, none from real data.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);
const PDF = Buffer.from(
  '%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 72 72]>>endobj\ntrailer<</Root 1 0 R/Size 4>>\n%%EOF\n',
);
function wav(): Buffer {
  const samples = 800; // 0.1 s at 8 kHz, 8-bit mono
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + samples, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(8000, 24);
  h.writeUInt32LE(8000, 28);
  h.writeUInt16LE(1, 32);
  h.writeUInt16LE(8, 34);
  h.write('data', 36);
  h.writeUInt32LE(samples, 40);
  return Buffer.concat([h, Buffer.alloc(samples, 128)]);
}

describe.skipIf(!enabled)('Cloudinary free account (6e, real requests, synthetic files)', () => {
  const creds = parseCloudinaryUrl(process.env.CLOUDINARY_URL ?? 'cloudinary://x:y@z');
  const storage = new CloudinaryStorage(creds);
  const run = `spectra-dev-test/${Date.now()}-${randomBytes(3).toString('hex')}`;
  const created: [string, ResourceType][] = [];
  const id = (n: string) => `${run}/${n}`;

  afterAll(async () => {
    for (const [p, t] of created) await storage.delete(p, t).catch(() => undefined);
  });

  async function browserUpload(
    publicId: string,
    type: ResourceType,
    formats: string[],
    data: Buffer,
    ext: string,
    tamper?: (f: Record<string, string>) => Record<string, string>,
  ) {
    const { uploadUrl, fields } = storage.signUpload({
      publicId,
      resourceType: type,
      allowedFormats: formats,
    });
    expect(JSON.stringify(fields)).not.toContain(creds.apiSecret);
    const form = new FormData();
    for (const [k, v] of Object.entries(tamper ? tamper(fields) : fields)) form.set(k, v);
    form.set('file', new Blob([new Uint8Array(data)]), `file.${ext}`);
    return fetch(uploadUrl, { method: 'POST', body: form });
  }

  it('signed browser upload lands authenticated; bytes and type are what Cloudinary reports', async () => {
    created.push([id('img'), 'image']);
    const res = await browserUpload(id('img'), 'image', ['png'], PNG, 'png');
    expect(res.status).toBe(200);
    const info = await storage.getAsset(id('img'), 'image');
    expect(info).toMatchObject({
      resourceType: 'image',
      format: 'png',
      deliveryType: 'authenticated',
    });
    // Cloudinary may normalise an image (a 70-byte input is stored as 69 bytes): its reported
    // size and bytes are authoritative, never the browser's declared ones.
    const stored = await storage.download(id('img'), 'image', 1_000_000);
    expect(stored.length).toBe(info!.bytes);
    expect(stored.subarray(0, 8).equals(PNG.subarray(0, 8))).toBe(true); // still a PNG
  });

  it('refuses a tampered signature, a file outside the allowed formats, and an overwrite', async () => {
    const bad = await browserUpload(id('tamper'), 'image', ['png'], PNG, 'png', (f) => ({
      ...f,
      public_id: id('other'),
    }));
    expect(bad.status).toBeGreaterThanOrEqual(400);
    created.push([id('other'), 'image']);
    expect(await storage.getAsset(id('other'), 'image')).toBeNull();

    created.push([id('wrongfmt'), 'image']);
    const wrong = await browserUpload(id('wrongfmt'), 'image', ['png'], PDF, 'pdf');
    expect(wrong.status).toBeGreaterThanOrEqual(400);
    expect(await storage.getAsset(id('wrongfmt'), 'image')).toBeNull();

    // A replay of signed fields with different bytes must not replace the stored file (5h-S01).
    const before = await storage.download(id('img'), 'image', 1_000_000);
    await browserUpload(id('img'), 'image', ['png'], Buffer.concat([PNG, PNG]), 'png');
    const after = await storage.download(id('img'), 'image', 1_000_000);
    expect(after.equals(before)).toBe(true);
  });

  it('stores a document (raw) and audio (video resource type) server-side and reads them back', async () => {
    created.push([id('doc.pdf'), 'raw'], [id('audio'), 'video']);
    const doc = await storage.put({
      publicId: id('doc.pdf'),
      resourceType: 'raw',
      format: 'pdf',
      data: PDF,
    });
    expect(doc).toMatchObject({ resourceType: 'raw', deliveryType: 'authenticated' });
    expect((await storage.download(id('doc.pdf'), 'raw', 1_000_000)).equals(PDF)).toBe(true);

    const audio = await storage.put({
      publicId: id('audio'),
      resourceType: 'video',
      format: 'wav',
      data: wav(),
    });
    expect(audio).toMatchObject({ resourceType: 'video', deliveryType: 'authenticated' });
    expect((await storage.download(id('audio'), 'video', 1_000_000)).length).toBe(wav().length);
  });

  it('is not publicly reachable: unsigned delivery URLs do not serve the file', async () => {
    const base = `https://res.cloudinary.com/${creds.cloudName}`;
    for (const url of [
      `${base}/image/upload/${id('img')}.png`,
      `${base}/image/authenticated/${id('img')}.png`,
      `${base}/raw/authenticated/${id('doc.pdf')}`,
      `${base}/raw/upload/${id('doc.pdf')}`,
    ]) {
      const r = await fetch(url);
      expect(r.status, url.replace(creds.cloudName, '<cloud>')).not.toBe(200);
    }
  });

  it('bounds downloads, treats wrong credentials as retryable, and deletes idempotently', async () => {
    const big = await storage.download(id('img'), 'image', 10).catch((e: unknown) => e);
    expect(isMediaProviderError(big)).toBe(true);

    const wrongSecret = new CloudinaryStorage({ ...creds, apiSecret: 'not-the-secret' });
    const err = await wrongSecret.getAsset(id('img'), 'image').catch((e: unknown) => e);
    // Wrong or rotated credentials are retried, never treated as a verdict on the file (M1).
    expect(isMediaProviderError(err) && err.retryable).toBe(true);

    await storage.delete(id('img'), 'image');
    await storage.delete(id('img'), 'image'); // again: no error
    expect(await storage.getAsset(id('img'), 'image')).toBeNull();
  });
});

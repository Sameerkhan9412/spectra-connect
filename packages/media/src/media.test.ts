import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { ClamAvScanner } from './clamav';
import { cloudinarySignature, CloudinaryStorage, parseCloudinaryUrl } from './cloudinary';
import {
  EICAR,
  memoryMockMediaStore,
  MOCK_SCANNER_OUTAGE_MARKER,
  MockMediaStorage,
  MockScanner,
} from './mock';
import { sniffFormat } from './sniff';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const PDF = Buffer.from('%PDF-1.7\n...');

describe('content sniffing (MEDIA-003)', () => {
  it('identifies real types and active content', () => {
    expect(sniffFormat(PNG)).toBe('png');
    expect(sniffFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0]))).toBe('jpg');
    expect(sniffFormat(PDF)).toBe('pdf');
    expect(sniffFormat(Buffer.from('\0\0\0\x18ftypmp42'))).toBe('mp4');
    expect(sniffFormat(Buffer.from('<svg xmlns="x"><script/></svg>'))).toBe('svg');
    expect(sniffFormat(Buffer.from('<!DOCTYPE html><p>'))).toBe('html');
    expect(sniffFormat(Buffer.from('plain text file'))).toBeNull();
  });
});

describe('mock storage (signed uploads like Cloudinary)', () => {
  const now = () => new Date('2026-12-03T10:00:00Z');
  const storage = () =>
    new MockMediaStorage(
      memoryMockMediaStore(),
      'mock-media-secret-0000',
      '/api/media/mock-upload',
      now,
    );

  it('accepts a correctly signed upload of an allowed format', async () => {
    const s = storage();
    const p = s.signUpload({
      publicId: 'dev/o1/campaign_media/a1',
      resourceType: 'image',
      allowedFormats: ['png', 'jpg'],
    });
    expect(p.fields.signature).toMatch(/^[0-9a-f]{64}$/);
    expect(await s.acceptUpload(p.fields, PNG)).toEqual({ ok: true });
    expect(await s.getAsset('dev/o1/campaign_media/a1')).toMatchObject({
      format: 'png',
      bytes: PNG.length,
    });
  });

  it('refuses tampered fields, wrong content and expired signatures', async () => {
    const s = storage();
    const p = s.signUpload({ publicId: 'x/1', resourceType: 'image', allowedFormats: ['png'] });
    expect(await s.acceptUpload({ ...p.fields, public_id: 'x/other' }, PNG)).toEqual({
      ok: false,
      reason: 'signature',
    });
    expect(await s.acceptUpload(p.fields, PDF)).toEqual({ ok: false, reason: 'format' });
    const late = new MockMediaStorage(
      memoryMockMediaStore(),
      'mock-media-secret-0000',
      '/u',
      () => new Date('2026-12-03T12:00:00Z'),
    );
    expect(await late.acceptUpload(p.fields, PNG)).toEqual({ ok: false, reason: 'expired' });
  });
});

describe('mock scanner (ADR-008)', () => {
  it('flags EICAR, reports outages, passes clean files', async () => {
    const sc = new MockScanner();
    expect(await sc.scan(Buffer.from(EICAR))).toEqual({
      verdict: 'infected',
      signature: 'Eicar-Test-Signature',
    });
    expect((await sc.scan(Buffer.from(MOCK_SCANNER_OUTAGE_MARKER))).verdict).toBe('error');
    expect(await sc.scan(PNG)).toEqual({ verdict: 'clean' });
  });
});

describe('ClamAV INSTREAM client (fake clamd)', () => {
  it('parses OK / FOUND and fails closed on errors', async () => {
    const server = createServer((sock) => {
      let buf = Buffer.alloc(0);
      sock.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        if (buf.subarray(buf.length - 4).equals(Buffer.alloc(4))) {
          sock.end(
            buf.includes(Buffer.from('EICAR')) ? 'stream: Eicar-Signature FOUND\0' : 'stream: OK\0',
          );
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const sc = new ClamAvScanner('127.0.0.1', port, 2000);
    expect(await sc.scan(PNG)).toEqual({ verdict: 'clean' });
    expect(await sc.scan(Buffer.from(EICAR))).toEqual({
      verdict: 'infected',
      signature: 'Eicar-Signature',
    });
    server.close();
    expect((await new ClamAvScanner('127.0.0.1', 1, 500).scan(PNG)).verdict).toBe('error');
  });
});

describe('Cloudinary adapter (no network: fake fetch)', () => {
  it('parses CLOUDINARY_URL and signs with sorted params plus secret (C1)', () => {
    expect(parseCloudinaryUrl('cloudinary://123:abc@demo')).toEqual({
      apiKey: '123',
      apiSecret: 'abc',
      cloudName: 'demo',
    });
    const sig = cloudinarySignature(
      { timestamp: '1', public_id: 'p', api_key: 'k', file: 'f' },
      'secret',
    );
    expect(sig).toBe(cloudinarySignature({ public_id: 'p', timestamp: '1' }, 'secret'));
  });

  it('signs authenticated uploads and treats lookups and failures correctly', async () => {
    let status = 200;
    const fake = ((url: string) =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            public_id: 'p',
            resource_type: 'image',
            format: 'png',
            bytes: 12,
            type: 'authenticated',
          }),
          { status: url.includes('missing') ? 404 : status },
        ),
      )) as unknown as typeof fetch;
    const c = new CloudinaryStorage({
      cloudName: 'demo',
      apiKey: 'k',
      apiSecret: 's',
      fetch: fake,
      now: () => new Date(0),
    });
    const up = c.signUpload({ publicId: 'p', resourceType: 'image', allowedFormats: ['png'] });
    expect(up.uploadUrl).toBe('https://api.cloudinary.com/v1_1/demo/image/upload');
    expect(up.fields).toMatchObject({
      type: 'authenticated',
      api_key: 'k',
      allowed_formats: 'png',
    });
    expect(JSON.stringify(up)).not.toContain('"s"');
    expect(await c.getAsset('p', 'image')).toMatchObject({
      format: 'png',
      bytes: 12,
      deliveryType: 'authenticated',
    });
    expect(await c.getAsset('missing', 'image')).toBeNull();
    status = 503;
    await expect(c.getAsset('p', 'image')).rejects.toMatchObject({ retryable: true });
  });
});

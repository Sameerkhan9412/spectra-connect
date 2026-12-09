import { createHmac, timingSafeEqual } from 'node:crypto';
import { FORMATS } from './formats';
import { sniffFormat } from './sniff';
import {
  MediaProviderError,
  type MediaStorage,
  type ResourceType,
  type ScanVerdict,
  type Scanner,
  type StoredAssetInfo,
  type UploadParams,
} from './types';

/**
 * Mock media storage (default in development and test; never in production). It mirrors the
 * Cloudinary flow: signed upload parameters, a browser upload to an upload URL (here a route of
 * the web app), an admin lookup, server-side download and delete. Objects live in a store shared
 * by the web app and the worker (MongoDB in the platform).
 */

export interface MockObject {
  publicId: string;
  resourceType: ResourceType;
  format: string;
  data: Buffer;
}

export interface MockMediaStore {
  get(publicId: string): Promise<MockObject | null>;
  put(obj: MockObject): Promise<void>;
  /** Stores only when nothing exists under the public ID (5h-S01: uploads never overwrite). */
  insert(obj: MockObject): Promise<boolean>;
  delete(publicId: string): Promise<void>;
}

export function memoryMockMediaStore(): MockMediaStore {
  const m = new Map<string, MockObject>();
  return {
    get: (id) => Promise.resolve(m.get(id) ?? null),
    put: (o) => (m.set(o.publicId, { ...o }), Promise.resolve()),
    insert: (o) => {
      if (m.has(o.publicId)) return Promise.resolve(false);
      m.set(o.publicId, { ...o });
      return Promise.resolve(true);
    },
    delete: (id) => (m.delete(id), Promise.resolve()),
  };
}

/** Largest object the mock keeps (a MongoDB document holds at most 16 MB). */
export const MOCK_MAX_BYTES = 15 * 1024 * 1024;
const SIGN_TTL_S = 3600; // like Cloudinary signatures (C1)

function signFields(fields: Record<string, string>, secret: string): string {
  const payload = Object.keys(fields)
    .sort()
    .map((k) => `${k}=${fields[k]}`)
    .join('&');
  return createHmac('sha256', secret).update(payload).digest('hex');
}

export class MockMediaStorage implements MediaStorage {
  readonly name = 'mock' as const;

  constructor(
    private readonly store: MockMediaStore,
    private readonly secret: string,
    private readonly uploadUrl = '/api/media/mock-upload',
    private readonly now: () => Date = () => new Date(),
  ) {
    if (secret.length < 16) throw new Error('mock media secret too short');
  }

  signUpload(input: {
    publicId: string;
    resourceType: ResourceType;
    allowedFormats: readonly string[];
  }): UploadParams {
    const fields: Record<string, string> = {
      public_id: input.publicId,
      resource_type: input.resourceType,
      type: 'authenticated',
      allowed_formats: input.allowedFormats.join(','),
      timestamp: String(Math.floor(this.now().getTime() / 1000)),
    };
    return {
      uploadUrl: this.uploadUrl,
      fields: { ...fields, signature: signFields(fields, this.secret) },
    };
  }

  /**
   * The mock upload endpoint: checks the signature and age, the allowed formats against the real
   * content, then stores the object. Returns null when the upload is refused.
   */
  async acceptUpload(
    fields: Record<string, string>,
    data: Buffer,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const { signature, ...rest } = fields;
    // 5h-S08: exactly the signed field set, each well-formed.
    const keys = Object.keys(rest).sort().join(',');
    if (keys !== 'allowed_formats,public_id,resource_type,timestamp,type')
      return { ok: false, reason: 'fields' };
    if (
      !/^[A-Za-z0-9_/.-]{1,200}$/.test(rest.public_id!) ||
      rest.public_id!.includes('..') ||
      !['image', 'video', 'raw'].includes(rest.resource_type!) ||
      rest.type !== 'authenticated'
    )
      return { ok: false, reason: 'fields' };
    const expected = signFields(rest, this.secret);
    const given = Buffer.from(signature ?? '', 'hex');
    const want = Buffer.from(expected, 'hex');
    if (given.length !== want.length || !timingSafeEqual(given, want))
      return { ok: false, reason: 'signature' };
    const age = this.now().getTime() / 1000 - Number(rest.timestamp);
    if (!(age >= -60 && age <= SIGN_TTL_S)) return { ok: false, reason: 'expired' };
    if (data.length === 0 || data.length > MOCK_MAX_BYTES) return { ok: false, reason: 'size' };
    // Like Cloudinary, the allowed formats are extensions; the mock checks the real content.
    const sniffed = sniffFormat(data);
    const allowed = (rest.allowed_formats ?? '').split(',').filter(Boolean);
    const format = allowed.find((ext) => FORMATS[ext]?.sniff === sniffed);
    if (!format) return { ok: false, reason: 'format' };
    // 5h-S01: a signed upload never replaces a stored (possibly already scanned) object.
    const stored = await this.store.insert({
      publicId: rest.public_id!,
      resourceType: rest.resource_type as ResourceType,
      format,
      data,
    });
    return stored ? { ok: true } : { ok: false, reason: 'exists' };
  }

  async getAsset(publicId: string): Promise<StoredAssetInfo | null> {
    const o = await this.store.get(publicId);
    return o
      ? {
          publicId,
          resourceType: o.resourceType,
          format: o.format,
          bytes: o.data.length,
          deliveryType: 'authenticated',
        }
      : null;
  }

  async download(publicId: string, _rt: ResourceType, maxBytes: number): Promise<Buffer> {
    const o = await this.store.get(publicId);
    if (!o) throw new MediaProviderError('object not found', false);
    if (o.data.length > maxBytes) throw new MediaProviderError('object too large', false);
    return o.data;
  }

  async delete(publicId: string): Promise<void> {
    await this.store.delete(publicId);
  }

  async put(input: {
    publicId: string;
    resourceType: ResourceType;
    format: string;
    data: Buffer;
  }): Promise<StoredAssetInfo> {
    if (input.data.length > MOCK_MAX_BYTES) throw new MediaProviderError('object too large', false);
    await this.store.put({ ...input });
    return {
      publicId: input.publicId,
      resourceType: input.resourceType,
      format: input.format,
      bytes: input.data.length,
      deliveryType: 'authenticated',
    };
  }
}

/** The EICAR anti-malware test string (harmless; every scanner reports it as infected). */
export const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
/** Content containing this marker makes the mock scanner report an outage (FS-25). */
export const MOCK_SCANNER_OUTAGE_MARKER = 'SPECTRA-MOCK-SCANNER-OUTAGE';

/** Deterministic mock scanner (ADR-008): EICAR → infected; outage marker → error. */
export class MockScanner implements Scanner {
  readonly name = 'mock' as const;
  scan(data: Buffer): Promise<ScanVerdict> {
    const text = data.toString('latin1');
    if (text.includes(MOCK_SCANNER_OUTAGE_MARKER))
      return Promise.resolve({ verdict: 'error', reason: 'scanner unavailable' });
    if (text.includes(EICAR))
      return Promise.resolve({ verdict: 'infected', signature: 'Eicar-Test-Signature' });
    return Promise.resolve({ verdict: 'clean' });
  }
}

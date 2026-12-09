import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  MediaProviderError,
  type MediaStorage,
  type ResourceType,
  type StoredAssetInfo,
  type UploadParams,
} from './types';

/**
 * Cloudinary adapter (MEDIA-001/002/005/008/010).
 *
 * Verified 02-12-2026 (PROVIDER_FACTS C1, C2): every parameter except file, cloud_name,
 * resource_type and api_key is signed (sorted `k=v` joined by `&`, then the API secret appended,
 * SHA-1 or SHA-256); signatures are valid 1 h; `type=authenticated` keeps delivery private; signed
 * delivery URLs never expire, so content reaches browsers only through our authorized proxy.
 *
 * Endpoint paths and response fields (`/resources/{type}/authenticated/{id}`, `/download`,
 * `/destroy`) follow the Cloudinary API reference [VERIFY in a real account before enabling].
 */
export interface CloudinaryOptions {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}

/** Parses `cloudinary://<api_key>:<api_secret>@<cloud_name>`. */
export function parseCloudinaryUrl(url: string): {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
} {
  const m = /^cloudinary:\/\/([^:]+):([^@]+)@([a-z0-9_-]+)$/i.exec(url.trim());
  if (!m) throw new Error('CLOUDINARY_URL must look like cloudinary://key:secret@cloud');
  return { apiKey: m[1]!, apiSecret: m[2]!, cloudName: m[3]! };
}

export function cloudinarySignature(params: Record<string, string>, apiSecret: string): string {
  const payload = Object.keys(params)
    .filter(
      (k) => params[k] !== '' && !['file', 'cloud_name', 'resource_type', 'api_key'].includes(k),
    )
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return createHash('sha256')
    .update(payload + apiSecret)
    .digest('hex');
}

const resource = z.object({
  public_id: z.string(),
  resource_type: z.enum(['image', 'video', 'raw']),
  format: z.string().optional(),
  bytes: z.number().int().nonnegative(),
  type: z.string(),
});

/**
 * Only an answer that will never change is permanent. Rate limits, rotated or wrong credentials
 * (401/403), timeouts and server errors are retried, so a provider or credential outage can never
 * destroy a customer's quarantined file (6e review M1).
 */
export const retryableStatus = (status: number) => ![400, 404, 410, 413, 415, 422].includes(status);

export class CloudinaryStorage implements MediaStorage {
  readonly name = 'cloudinary' as const;
  private readonly f: typeof fetch;
  private readonly now: () => Date;
  private readonly timeoutMs: number;
  private readonly base: string;
  private readonly auth: string;

  constructor(private readonly o: CloudinaryOptions) {
    this.f = o.fetch ?? fetch;
    this.now = o.now ?? (() => new Date());
    this.timeoutMs = o.timeoutMs ?? 20_000;
    this.base = `https://api.cloudinary.com/v1_1/${encodeURIComponent(o.cloudName)}`;
    this.auth = `Basic ${Buffer.from(`${o.apiKey}:${o.apiSecret}`).toString('base64')}`;
  }

  private ts() {
    return String(Math.floor(this.now().getTime() / 1000));
  }

  signUpload(input: {
    publicId: string;
    resourceType: ResourceType;
    allowedFormats: readonly string[];
    notificationUrl?: string;
  }): UploadParams {
    const params: Record<string, string> = {
      public_id: input.publicId,
      type: 'authenticated',
      allowed_formats: input.allowedFormats.join(','),
      // 5h-S01: a re-post of the signed fields must never replace a scanned file.
      overwrite: 'false',
      timestamp: this.ts(),
      ...(input.notificationUrl ? { notification_url: input.notificationUrl } : {}),
    };
    return {
      uploadUrl: `${this.base}/${input.resourceType}/upload`,
      fields: {
        ...params,
        api_key: this.o.apiKey,
        signature: cloudinarySignature(params, this.o.apiSecret),
      },
    };
  }

  private async call(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.f(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch {
      throw new MediaProviderError('Cloudinary unreachable', true);
    }
  }

  async getAsset(publicId: string, resourceType: ResourceType): Promise<StoredAssetInfo | null> {
    const res = await this.call(
      `${this.base}/resources/${resourceType}/authenticated/${encodeURIComponent(publicId)}`,
      { headers: { authorization: this.auth } },
    );
    if (res.status === 404) return null;
    if (!res.ok)
      throw new MediaProviderError(
        `Cloudinary lookup failed (${res.status})`,
        retryableStatus(res.status),
      );
    const r = resource.parse(await res.json());
    return {
      publicId: r.public_id,
      resourceType: r.resource_type,
      // Raw files have no `format`: Cloudinary keeps the extension in the public ID (found in
      // 6e). The content itself is still checked by the scan step.
      format: r.format ?? /\.([a-z0-9]{1,5})$/i.exec(r.public_id)?.[1]?.toLowerCase() ?? 'bin',
      bytes: r.bytes,
      deliveryType:
        r.type === 'authenticated' ? 'authenticated' : r.type === 'private' ? 'private' : 'upload',
    };
  }

  /** Short-lived private download (C2), fetched server-side only and bounded in size. */
  async download(publicId: string, resourceType: ResourceType, maxBytes: number): Promise<Buffer> {
    const params: Record<string, string> = {
      public_id: publicId,
      type: 'authenticated',
      timestamp: this.ts(),
      expires_at: String(Math.floor(this.now().getTime() / 1000) + 300),
    };
    const q = new URLSearchParams({
      ...params,
      api_key: this.o.apiKey,
      signature: cloudinarySignature(params, this.o.apiSecret),
    });
    const res = await this.call(`${this.base}/${resourceType}/download?${q.toString()}`, {});
    if (!res.ok)
      throw new MediaProviderError(
        `Cloudinary download failed (${res.status})`,
        retryableStatus(res.status),
      );
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (declared > maxBytes) throw new MediaProviderError('object too large', false);
    // 5h-S07: counted while reading, so an unannounced large body is cut off early.
    const reader = (res.body as ReadableStream<Uint8Array> | null)?.getReader();
    if (!reader) return Buffer.alloc(0);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new MediaProviderError('object too large', false);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  }

  async delete(publicId: string, resourceType: ResourceType): Promise<void> {
    const params: Record<string, string> = {
      public_id: publicId,
      type: 'authenticated',
      invalidate: 'true',
      timestamp: this.ts(),
    };
    const body = new URLSearchParams({
      ...params,
      api_key: this.o.apiKey,
      signature: cloudinarySignature(params, this.o.apiSecret),
    });
    const res = await this.call(`${this.base}/${resourceType}/destroy`, { method: 'POST', body });
    if (!res.ok)
      throw new MediaProviderError(
        `Cloudinary delete failed (${res.status})`,
        retryableStatus(res.status),
      );
  }

  async put(input: {
    publicId: string;
    resourceType: ResourceType;
    format: string;
    data: Buffer;
  }): Promise<StoredAssetInfo> {
    const params: Record<string, string> = {
      public_id: input.publicId,
      type: 'authenticated',
      timestamp: this.ts(),
    };
    const form = new FormData();
    for (const [k, v] of Object.entries({
      ...params,
      api_key: this.o.apiKey,
      signature: cloudinarySignature(params, this.o.apiSecret),
    }))
      form.set(k, v);
    form.set('file', new Blob([new Uint8Array(input.data)]), `upload.${input.format}`);
    const res = await this.call(`${this.base}/${input.resourceType}/upload`, {
      method: 'POST',
      body: form,
    });
    if (!res.ok)
      throw new MediaProviderError(
        `Cloudinary upload failed (${res.status})`,
        retryableStatus(res.status),
      );
    const r = resource.parse(await res.json());
    return {
      publicId: r.public_id,
      resourceType: r.resource_type,
      format: r.format ?? input.format,
      bytes: r.bytes,
      deliveryType: 'authenticated',
    };
  }
}

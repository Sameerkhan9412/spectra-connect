/**
 * Media storage and scanning contracts (MEDIA-001…012, ADR-008). Every upload lands as
 * authenticated/private; clients never receive storage credentials or permanent delivery URLs.
 */

export type ResourceType = 'image' | 'video' | 'raw';

export interface UploadParams {
  /** Where the browser posts the file (multipart/form-data with `fields` + `file`). */
  uploadUrl: string;
  /** Signed form fields. Contains no secret. */
  fields: Record<string, string>;
}

/** What the storage reports about a stored object (authoritative, never browser metadata). */
export interface StoredAssetInfo {
  publicId: string;
  resourceType: ResourceType;
  format: string;
  bytes: number;
  deliveryType: 'authenticated' | 'private' | 'upload';
}

export interface MediaStorage {
  readonly name: 'mock' | 'cloudinary';
  /** Signed, constrained upload parameters for one server-generated public ID (MEDIA-001). */
  signUpload(input: {
    publicId: string;
    resourceType: ResourceType;
    allowedFormats: readonly string[];
    notificationUrl?: string;
  }): UploadParams;
  /** Admin lookup of an uploaded object (MEDIA-002); null when it does not exist. */
  getAsset(publicId: string, resourceType: ResourceType): Promise<StoredAssetInfo | null>;
  /** Server-side download (scanning, validation, streaming proxy, provider upload). */
  download(publicId: string, resourceType: ResourceType, maxBytes: number): Promise<Buffer>;
  /** Idempotent delete (MEDIA-010). */
  delete(publicId: string, resourceType: ResourceType): Promise<void>;
  /** Server-side store (inbound media, MEDIA-008). */
  put(input: {
    publicId: string;
    resourceType: ResourceType;
    format: string;
    data: Buffer;
  }): Promise<StoredAssetInfo>;
}

export type ScanVerdict =
  | { verdict: 'clean' }
  | { verdict: 'infected'; signature: string }
  | { verdict: 'error'; reason: string };

/** Pluggable malware scanner (MEDIA-004, ADR-008). Errors never mean "clean" (fail-closed). */
export interface Scanner {
  readonly name: 'mock' | 'clamav';
  /** Largest file the scanner accepts; larger files are rejected, never passed (5h-S11). */
  readonly maxBytes?: number;
  scan(data: Buffer): Promise<ScanVerdict>;
}

export class MediaProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'MediaProviderError';
  }
}

export function isMediaProviderError(err: unknown): err is MediaProviderError {
  return (
    err instanceof Error &&
    err.name === 'MediaProviderError' &&
    typeof (err as { retryable?: unknown }).retryable === 'boolean'
  );
}

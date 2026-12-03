import { createHmac } from 'node:crypto';
import {
  ClamAvScanner,
  CloudinaryStorage,
  MOCK_MAX_BYTES,
  MockMediaStorage,
  MockScanner,
  parseCloudinaryUrl,
  type MediaStorage,
  type MockMediaStore,
  type MockObject,
  type ResourceType,
  type Scanner,
} from '@spectra/media';
import { Schema, type Connection, type Model } from 'mongoose';

interface MockMediaObjectDoc {
  _id: string;
  resourceType: ResourceType;
  format: string;
  data: Buffer;
}

/**
 * Mock media objects in MongoDB, shared by the web app (upload route) and the worker (scan).
 * Development and test only: configuration refuses mock adapters in production. Like the mock
 * payment state, this collection stands in for the external provider (it is not tenant data
 * read by features), keyed by public ID, which embeds the organization.
 */
function toBuffer(raw: unknown): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  // BSON Binary from lean reads: `.buffer` is a Uint8Array view of exactly the stored bytes.
  return Buffer.from((raw as { buffer: Uint8Array }).buffer);
}

export function mongoMockMediaStore(conn: Connection): MockMediaStore {
  const M =
    (conn.models.MockMediaObject as Model<MockMediaObjectDoc> | undefined) ??
    conn.model<MockMediaObjectDoc>(
      'MockMediaObject',
      new Schema<MockMediaObjectDoc>(
        {
          _id: { type: String, required: true },
          resourceType: { type: String, required: true },
          format: { type: String, required: true },
          data: { type: Buffer, required: true },
        },
        { versionKey: false, strict: 'throw', collection: 'mock_media_objects' },
      ),
    );
  return {
    async get(publicId) {
      const d = await M.findById(publicId).lean();
      return d
        ? ({
            publicId,
            resourceType: d.resourceType,
            format: d.format,
            data: toBuffer(d.data),
          } satisfies MockObject)
        : null;
    },
    async put(o) {
      await M.replaceOne(
        { _id: o.publicId },
        { _id: o.publicId, resourceType: o.resourceType, format: o.format, data: o.data },
        { upsert: true },
      );
    },
    async insert(o) {
      try {
        await M.create({
          _id: o.publicId,
          resourceType: o.resourceType,
          format: o.format,
          data: o.data,
        });
        return true;
      } catch (err) {
        if ((err as { code?: number }).code === 11000) return false;
        throw err;
      }
    },
    async delete(publicId) {
      await M.deleteOne({ _id: publicId });
    },
  };
}

export interface MediaAdapterConfig {
  MEDIA_STORAGE: 'mock' | 'cloudinary';
  SCANNER: 'mock' | 'clamav';
  CLOUDINARY_URL?: string | undefined;
  CLAMAV_HOST?: string | undefined;
  CLAMAV_PORT: number;
}

/** Storage and scanner adapters per configuration (ADR-008, D-042). */
export function createMediaAdapters(
  cfg: MediaAdapterConfig,
  conn: Connection,
  /** Secret the mock upload signature is derived from (never the Cloudinary secret). */
  mockSecretSeed: string,
  mockUploadUrl = '/api/media/mock-upload',
): {
  storage: MediaStorage;
  scanner: Scanner;
  storageMaxBytes: number;
  mock: MockMediaStorage | null;
} {
  let storage: MediaStorage;
  let mock: MockMediaStorage | null = null;
  let storageMaxBytes: number;
  if (cfg.MEDIA_STORAGE === 'cloudinary') {
    storage = new CloudinaryStorage(parseCloudinaryUrl(cfg.CLOUDINARY_URL ?? ''));
    // Larger uploads need chunking (PROVIDER_FACTS C1); free-plan file limits are unverified.
    storageMaxBytes = 100 * 1024 * 1024;
  } else {
    const secret = createHmac('sha256', mockSecretSeed).update('mock-media-upload').digest('hex');
    mock = new MockMediaStorage(mongoMockMediaStore(conn), secret, mockUploadUrl);
    storage = mock;
    storageMaxBytes = MOCK_MAX_BYTES;
  }
  const scanner: Scanner =
    cfg.SCANNER === 'clamav'
      ? new ClamAvScanner(cfg.CLAMAV_HOST ?? '', cfg.CLAMAV_PORT)
      : new MockScanner();
  return { storage, scanner, storageMaxBytes, mock };
}

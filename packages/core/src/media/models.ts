import { Schema, type Connection, type Model, type Types } from 'mongoose';
import { tenantGuardPlugin } from '../tenant-guard';

/** Media metadata (MEDIA-012, DATA_MODEL §3.6). The files live in media storage, never here. */

export const MEDIA_CATEGORIES = ['library', 'attachment', 'inbound'] as const;
export type MediaCategory = (typeof MEDIA_CATEGORIES)[number];

export const MEDIA_STATUSES = [
  'pending_upload',
  'quarantined',
  'available',
  'rejected',
  'expired',
  'deleted',
] as const;
export type MediaStatus = (typeof MEDIA_STATUSES)[number];

export interface MediaAssetDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  category: MediaCategory;
  kind: 'image' | 'video' | 'audio' | 'document';
  /** Declared (then verified) extension, from the format table (MEDIA-003). */
  ext: string;
  status: MediaStatus;
  publicId: string;
  resourceType: 'image' | 'video' | 'raw';
  /** Declared size until confirmed, then the size reported by storage. */
  bytes: number;
  originalName: string;
  uploadedBy: string;
  /** Upload intents not confirmed by then expire (MEDIA-011). */
  intentExpiresAt?: Date;
  sha256?: string;
  scan: {
    attempts: number;
    /** When the file entered quarantine (MEDIA-011 alert clock; the app clock, not the DB's). */
    since?: Date;
    nextAt?: Date;
    lastError?: string;
    verdict?: 'clean' | 'infected';
    signature?: string;
    at?: Date;
    /** Set once when an asset has waited for a verdict for more than 1 h (MEDIA-011). */
    alertedAt?: Date;
  };
  rejectReason?: string;
  /** Provider media IDs per number, valid 30 days (cached with a safety margin, MEDIA-007). */
  providerMedia: { numberId: Types.ObjectId; mediaId: string; expiresAt: Date }[];
  /** Inbound media (MEDIA-008): one asset per provider media ID. */
  source?: {
    providerMediaId: string;
    messageId: Types.ObjectId;
    contactId?: Types.ObjectId;
    /** D-070: whether the provider's checksum matched (`verified`) or was missing (`absent`). */
    providerChecksum?: 'verified' | 'absent';
  };
  /** Storage object removed (deletion is retried until it succeeds). */
  storageDeleted?: boolean;
  deletedAt?: Date;
  deletedBy?: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface MediaModels {
  MediaAsset: Model<MediaAssetDoc>;
}

function assetSchema() {
  const s = new Schema<MediaAssetDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      category: { type: String, enum: MEDIA_CATEGORIES, required: true },
      kind: { type: String, enum: ['image', 'video', 'audio', 'document'], required: true },
      ext: { type: String, required: true, maxlength: 5 },
      status: { type: String, enum: MEDIA_STATUSES, required: true },
      publicId: { type: String, required: true, maxlength: 200 },
      resourceType: { type: String, enum: ['image', 'video', 'raw'], required: true },
      bytes: { type: Number, required: true, min: 0 },
      originalName: { type: String, required: true, maxlength: 120 },
      uploadedBy: { type: String, required: true },
      intentExpiresAt: { type: Date },
      sha256: { type: String },
      scan: {
        attempts: { type: Number, required: true, default: 0 },
        since: { type: Date },
        nextAt: { type: Date },
        lastError: { type: String, maxlength: 200 },
        verdict: { type: String, enum: ['clean', 'infected'] },
        signature: { type: String, maxlength: 120 },
        at: { type: Date },
        alertedAt: { type: Date },
      },
      rejectReason: { type: String, maxlength: 200 },
      providerMedia: {
        type: [
          new Schema(
            {
              numberId: { type: Schema.Types.ObjectId, required: true },
              mediaId: { type: String, required: true, maxlength: 128 },
              expiresAt: { type: Date, required: true },
            },
            { _id: false },
          ),
        ],
        default: [],
      },
      source: {
        type: new Schema(
          {
            providerMediaId: { type: String, required: true, maxlength: 128 },
            messageId: { type: Schema.Types.ObjectId, required: true },
            contactId: { type: Schema.Types.ObjectId },
            providerChecksum: { type: String, enum: ['verified', 'absent'] },
          },
          { _id: false },
        ),
      },
      storageDeleted: { type: Boolean },
      deletedAt: { type: Date },
      deletedBy: { type: String },
      version: { type: Number, required: true, default: 0 },
    },
    { timestamps: true, versionKey: false, strict: 'throw', collection: 'media_assets' },
  );
  s.index({ publicId: 1 }, { unique: true });
  s.index({ organizationId: 1, status: 1, createdAt: -1 });
  s.index({ organizationId: 1, category: 1, createdAt: -1 });
  s.index(
    { organizationId: 1, 'source.providerMediaId': 1 },
    { unique: true, partialFilterExpression: { 'source.providerMediaId': { $exists: true } } },
  );
  s.index({ status: 1, 'scan.nextAt': 1 });
  s.index({ status: 1, intentExpiresAt: 1 });
  s.plugin(tenantGuardPlugin, { modelName: 'MediaAsset', collectionName: 'media_assets' });
  return s;
}

export function registerMediaModels(conn: Connection): MediaModels {
  return {
    MediaAsset:
      (conn.models.MediaAsset as Model<MediaAssetDoc> | undefined) ??
      conn.model<MediaAssetDoc>('MediaAsset', assetSchema()),
  };
}

import { createHash } from 'node:crypto';
import { assertFeature } from '../admin/flags';
import { findLiveSubscription } from '../billing/subscriptions';
import type { BillingDeps } from '../billing/wallet';
import { isDuplicateKeyError, trusted, withTxn } from '@spectra/database';
import {
  extForMime,
  extForSniff,
  extOf,
  FORMATS,
  isMediaProviderError,
  KIND_MAX_BYTES,
  sanitizeFilename,
  sniffFormat,
  type MediaStorage,
  type Scanner,
} from '@spectra/media';
import { AppError } from '@spectra/shared-types';
import {
  ProviderMediaGoneError,
  type ProviderAccountRef,
  type WhatsAppProvider,
} from '@spectra/whatsapp';
import { Types, type ClientSession, type Connection } from 'mongoose';
import { z } from 'zod';
import { recordAudit } from '../audit';
import { decide } from '../authz/matrix';
import { assertCan } from '../authz/policy';
import type { CampaignModels } from '../campaigns/models';
import {
  currentContext,
  runWithContext,
  systemTenantContext,
  type RequestContext,
} from '../context';
import { enqueue, PermanentJobError, type OutboxModel } from '../jobs/outbox';
import type { CoreModels } from '../models';
import type { WhatsAppModels } from '../whatsapp/models';
import type { MediaAssetDoc, MediaCategory, MediaModels, MediaStatus } from './models';
import { providerAccountRef } from '../whatsapp/account-ref';

/**
 * Media pipeline (MEDIA-001…012, LLD §12, ADR-008):
 * intent → browser upload (signed, authenticated) → server confirmation (storage lookup, never
 * browser metadata) → quarantined → content check + malware scan → available | rejected.
 * Unscanned files are never served or sent (BR-026, U-13); scanner outages keep files
 * quarantined and alert, never delete or pass them.
 */

export interface MediaDeps {
  conn: Connection;
  core: CoreModels;
  media: MediaModels;
  wa: WhatsAppModels;
  campaigns: CampaignModels;
  /** Plan lookups for feature flags (PLAT-002). */
  billing?: BillingDeps;
  outbox: OutboxModel;
  storage: MediaStorage;
  scanner: Scanner;
  provider: WhatsAppProvider;
  providerName: 'mock' | 'meta-cloud';
  now: () => Date;
  /** Public ID prefix (`{env}`), keeps environments apart in one storage account. */
  env: string;
  /** Storage quota per organization in bytes (MEDIA-009, PLACEHOLDER default 1 GB). */
  quotaBytes: number;
  /** Largest object the storage adapter keeps (the mock is limited by MongoDB documents). */
  storageMaxBytes: number;
  log?: {
    info: (o: object, m: string) => void;
    warn: (o: object, m: string) => void;
    error: (o: object, m: string) => void;
  };
  /** Realtime notification (5g inbox), set by the inbox factory. */
  realtime?: (
    session: ClientSession | null,
    organizationId: Types.ObjectId,
    event: {
      kind: string;
      conversationId?: Types.ObjectId | undefined;
      messageId?: Types.ObjectId;
    },
  ) => Promise<void>;
}

/** Which formats each category accepts (template headers: JPEG/PNG, MP4/3GP, PDF). */
export const CATEGORY_FORMATS: Readonly<Record<MediaCategory, readonly string[]>> = Object.freeze({
  library: ['jpg', 'png', 'mp4', '3gp', 'pdf'],
  attachment: Object.keys(FORMATS),
  inbound: Object.keys(FORMATS),
});

const INTENT_TTL_MS = 60 * 60_000; // MEDIA-011
const SCAN_ALERT_MS = 60 * 60_000; // MEDIA-011
const PROVIDER_MEDIA_TTL_MS = 29 * 24 * 3600_000; // M16: 30 days, minus a day of safety
const MAX_OPEN_INTENTS_PER_USER = 10; // 5h-S04/S05: also bounds the quota race
const LIVE_STATUSES: MediaStatus[] = ['pending_upload', 'quarantined', 'available'];

const STATUS_LABEL: Record<MediaStatus, string> = {
  pending_upload: 'Uploading',
  quarantined: 'Checking file',
  available: 'Ready',
  rejected: 'Rejected',
  expired: 'Upload not completed',
  deleted: 'Deleted',
};

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw new AppError('VALIDATION_FAILED', r.error.issues[0]?.message ?? 'Invalid input', {
      issues: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return r.data;
}

const idOf = (id: string) => {
  if (typeof id !== 'string' || !Types.ObjectId.isValid(id))
    throw new AppError('NOT_FOUND', 'File not found');
  return new Types.ObjectId(id);
};

export function maxBytesFor(deps: MediaDeps, ext: string) {
  const info = FORMATS[ext];
  return Math.min(info ? KIND_MAX_BYTES[info.kind] : 0, deps.storageMaxBytes);
}

/** Support agents see conversation files only (PERMISSION_MATRIX: media.view ⚙). */
const AGENT_CATEGORIES: MediaCategory[] = ['attachment', 'inbound'];

/**
 * Categories a role may see. 5h-S03: conversation files (received and sent attachments) only for
 * roles with inbox access; others (e.g. marketers) see the library only.
 */
function viewerCategories(ctx: RequestContext | undefined): MediaCategory[] | null {
  const role = ctx?.tenant?.role;
  if (!role) return ['library'];
  if (role === 'support_agent') return AGENT_CATEGORIES;
  if (decide(role, 'inbox.view').kind === 'deny') return ['library'];
  return null;
}

/** A signed upload is valid for 1 h; objects are re-deleted for a little longer (review M2). */
const SIGNATURE_GRACE_MS = 75 * 60_000;

export async function storageUsage(deps: MediaDeps, org: Types.ObjectId) {
  const [r] = await deps.media.MediaAsset.aggregate<{ used: number }>([
    {
      $match: {
        organizationId: org,
        status: trusted({ $in: LIVE_STATUSES }),
        // 5h-S04: files customers send are not counted, so outside senders cannot fill the
        // quota and block the team's uploads (they are tracked in storage usage reports).
        category: trusted({ $ne: 'inbound' }),
      },
    },
    { $group: { _id: null, used: { $sum: '$bytes' } } },
  ]);
  return { used: r?.used ?? 0, quota: deps.quotaBytes };
}

function assetView(a: MediaAssetDoc, extra: { canDelete: boolean; usage: number }) {
  return {
    id: a._id.toString(),
    name: a.originalName,
    kind: a.kind,
    ext: a.ext,
    category: a.category,
    status: a.status,
    statusLabel: STATUS_LABEL[a.status],
    bytes: a.bytes,
    createdAt: a.createdAt.toISOString(),
    rejectReason: a.status === 'rejected' ? (a.rejectReason ?? 'Rejected') : null,
    canDelete: extra.canDelete,
    usage: extra.usage,
  };
}
export type MediaView = ReturnType<typeof assetView>;

function canDeleteAsset(ctx: RequestContext | undefined, a: MediaAssetDoc) {
  const role = ctx?.tenant?.role;
  if (a.status === 'deleted') return false;
  if (role === 'organization_owner' || role === 'organization_admin') return true;
  return role === 'marketer' && ctx?.actor.kind === 'user' && a.uploadedBy === ctx.actor.userId;
}

/** Templates using an asset as header media (deleted templates are removed, not flagged). */
async function templateUsage(deps: MediaDeps, org: Types.ObjectId, ids: string[]) {
  if (ids.length === 0) return new Map<string, number>();
  const rows = await deps.wa.Template.find(
    {
      organizationId: org,
      'definition.header.mediaRef': trusted({ $in: ids }),
    },
    { 'definition.header': 1 },
  ).lean();
  const m = new Map<string, number>();
  for (const t of rows) {
    const ref = (t.definition.header as { mediaRef?: string } | undefined)?.mediaRef;
    if (ref) m.set(ref, (m.get(ref) ?? 0) + 1);
  }
  return m;
}

// ---------------------------------------------------------------- upload

const intentInput = z.strictObject({
  category: z.enum(['library', 'attachment']),
  filename: z.string().trim().min(1).max(200),
  bytes: z.number().int().positive(),
});

/** MEDIA-001: a signed, constrained upload for one server-generated public ID. */
export async function createUploadIntent(deps: MediaDeps, input: unknown) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'media.upload');
  const d = parse(intentInput, input);
  const org = tenant.organizationId;
  await assertFeature(
    deps.conn,
    'media_uploads',
    org,
    deps.billing ? (await findLiveSubscription(deps.billing, org))?.planCode : undefined,
  );
  if (d.category === 'library' && tenant.role === 'support_agent') {
    throw new AppError('FORBIDDEN', 'Support agents can attach files to conversations only');
  }
  const ext = extOf(d.filename);
  if (!ext || !CATEGORY_FORMATS[d.category].includes(ext)) {
    throw new AppError(
      'VALIDATION_FAILED',
      d.category === 'library'
        ? 'Use a JPG or PNG image, an MP4 or 3GP video, or a PDF document'
        : 'This file type is not supported',
    );
  }
  const info = FORMATS[ext]!;
  const max = maxBytesFor(deps, ext);
  if (d.bytes > max) {
    throw new AppError(
      'VALIDATION_FAILED',
      `This ${info.kind} is too large (maximum ${Math.floor(max / 1024 / 1024)} MB)`,
    );
  }
  const usage = await storageUsage(deps, org);
  if (usage.used + d.bytes > usage.quota) {
    throw new AppError('CONFLICT', 'Your media storage is full. Delete files you no longer need.');
  }
  const now = deps.now();
  const open = await deps.media.MediaAsset.countDocuments({
    organizationId: org,
    uploadedBy: actor.userId,
    status: 'pending_upload',
  });
  if (open >= MAX_OPEN_INTENTS_PER_USER) {
    throw new AppError('RATE_LIMITED', 'Too many uploads in progress. Try again shortly.');
  }
  const id = new Types.ObjectId();
  // Cloudinary keeps a raw file's extension as part of its public ID (found against the real
  // account in 6e); images and video do not.
  const publicId = `${deps.env}/${org.toString()}/${d.category}/${id.toString()}${
    info.resourceType === 'raw' ? `.${ext}` : ''
  }`;
  await deps.media.MediaAsset.create({
    _id: id,
    organizationId: org,
    category: d.category,
    kind: info.kind,
    ext,
    status: 'pending_upload',
    publicId,
    resourceType: info.resourceType,
    bytes: d.bytes,
    originalName: sanitizeFilename(d.filename),
    uploadedBy: actor.userId,
    intentExpiresAt: new Date(now.getTime() + INTENT_TTL_MS),
    scan: { attempts: 0 },
    providerMedia: [],
  });
  // 6e review M3: the check above and the insert are not atomic, so concurrent intents could each
  // pass it. Counting again now that this intent exists means at least one of any racing group
  // sees the others and withdraws (nothing was uploaded yet, so nothing needs deleting).
  const after = await storageUsage(deps, org);
  if (after.used > after.quota) {
    await deps.media.MediaAsset.deleteOne({
      _id: id,
      organizationId: org,
      status: 'pending_upload',
    });
    throw new AppError('CONFLICT', 'Your media storage is full. Delete files you no longer need.');
  }
  const signed = deps.storage.signUpload({
    publicId,
    resourceType: info.resourceType,
    allowedFormats: [ext],
  });
  return { assetId: id.toString(), kind: info.kind, maxBytes: max, ...signed };
}

/**
 * MEDIA-002: the uploader says "done"; the server asks storage what actually arrived and never
 * trusts browser metadata. Wrong type, size or delivery type → rejected and deleted.
 */
export async function confirmUpload(deps: MediaDeps, assetId: string) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'media.upload');
  const org = tenant.organizationId;
  const a = await deps.media.MediaAsset.findOne({ _id: idOf(assetId), organizationId: org }).lean();
  if (!a || a.uploadedBy !== actor.userId) throw new AppError('NOT_FOUND', 'File not found');
  if (a.status !== 'pending_upload') return mediaStatus(deps, assetId);
  const now = deps.now();
  if (a.intentExpiresAt && a.intentExpiresAt < now) {
    await expireIntent(deps, a);
    throw new AppError('CONFLICT', 'The upload took too long. Please upload the file again.');
  }
  const info = await deps.storage.getAsset(a.publicId, a.resourceType);
  if (!info) throw new AppError('CONFLICT', 'The upload has not arrived yet. Please try again.');
  const max = maxBytesFor(deps, a.ext);
  let reason: string | null = null;
  // 5h-S02: the same signed fields posted to another resource type are refused (and deleted).
  if (await strayCopies(deps, a)) reason = 'Unexpected upload';
  else if (info.format !== a.ext) reason = 'File type does not match its content';
  else if (info.bytes > max || info.bytes === 0) reason = 'File is too large or empty';
  else if (info.deliveryType === 'upload') reason = 'File was not stored privately';
  if (!reason) {
    const usage = await storageUsage(deps, org);
    if (usage.used - a.bytes + info.bytes > usage.quota) reason = 'Media storage is full';
  }
  await withTxn(
    deps.conn,
    async (session) => {
      const updated = await deps.media.MediaAsset.updateOne(
        { _id: a._id, organizationId: org, status: 'pending_upload' },
        reason
          ? {
              $set: { status: 'rejected', rejectReason: reason, bytes: info.bytes },
              $unset: { intentExpiresAt: 1 },
              $inc: { version: 1 },
            }
          : {
              $set: {
                status: 'quarantined',
                bytes: info.bytes,
                'scan.nextAt': now,
                'scan.since': now,
              },
              $unset: { intentExpiresAt: 1 },
              $inc: { version: 1 },
            },
        { session },
      );
      if (updated.modifiedCount !== 1) return;
      await enqueue(
        deps.outbox,
        session,
        reason
          ? {
              type: 'media.delete',
              organizationId: org,
              dedupKey: `media.delete:${a._id.toString()}`,
              payload: { organizationId: org.toString(), assetId: a._id.toString() },
            }
          : {
              type: 'media.scan',
              organizationId: org,
              dedupKey: `media.scan:${a._id.toString()}:0`,
              payload: { organizationId: org.toString(), assetId: a._id.toString() },
            },
        now,
      );
      await recordAudit(
        deps.core,
        ctx!,
        {
          action: reason ? 'media.rejected' : 'media.uploaded',
          target: { kind: 'media', id: a._id.toString() },
          diff: { kind: a.kind, bytes: info.bytes, ...(reason ? { reason } : {}) },
        },
        session,
        now,
      );
    },
    { maxAttempts: 10, baseBackoffMs: 10, maxBackoffMs: 200 },
  );
  return mediaStatus(deps, assetId);
}

const RESOURCE_TYPES = ['image', 'video', 'raw'] as const;

async function strayCopies(deps: MediaDeps, a: MediaAssetDoc) {
  if (deps.storage.name === 'mock') return false; // the mock keys objects by public ID only
  for (const rt of RESOURCE_TYPES) {
    if (rt !== a.resourceType && (await deps.storage.getAsset(a.publicId, rt))) return true;
  }
  return false;
}

/**
 * 5h-S01: the bytes read from storage must be the bytes that were scanned. A mismatch puts the
 * file back into quarantine (re-scanned) and raises an alert; the content is never used.
 */
async function verifiedDownload(deps: MediaDeps, a: MediaAssetDoc): Promise<Buffer | null> {
  const data = await deps.storage.download(a.publicId, a.resourceType, maxBytesFor(deps, a.ext));
  const digest = createHash('sha256').update(data).digest('hex');
  if (a.sha256 && digest === a.sha256) return data;
  const now = deps.now();
  deps.log?.error(
    { alert: 'media.integrity_mismatch', assetId: a._id.toString() },
    'stored file differs from the scanned file; back to quarantine',
  );
  await withTxn(deps.conn, async (session) => {
    const r = await deps.media.MediaAsset.updateOne(
      { _id: a._id, organizationId: a.organizationId, status: 'available' },
      {
        $set: { status: 'quarantined', 'scan.nextAt': now, 'scan.since': now },
        $unset: { sha256: 1, 'scan.verdict': 1 },
        $inc: { version: 1 },
      },
      { session },
    );
    if (r.modifiedCount === 1) {
      await enqueue(
        deps.outbox,
        session,
        {
          type: 'media.scan',
          organizationId: a.organizationId,
          dedupKey: `media.scan:${a._id.toString()}:${a.scan.attempts}:recheck`,
          payload: { organizationId: a.organizationId.toString(), assetId: a._id.toString() },
        },
        now,
      );
    }
  });
  return null;
}

async function expireIntent(deps: MediaDeps, a: MediaAssetDoc) {
  const now = deps.now();
  await withTxn(deps.conn, async (session) => {
    const r = await deps.media.MediaAsset.updateOne(
      { _id: a._id, organizationId: a.organizationId, status: 'pending_upload' },
      { $set: { status: 'expired' }, $unset: { intentExpiresAt: 1 }, $inc: { version: 1 } },
      { session },
    );
    if (r.modifiedCount === 1) {
      await enqueue(
        deps.outbox,
        session,
        {
          type: 'media.delete',
          organizationId: a.organizationId,
          dedupKey: `media.delete:${a._id.toString()}`,
          payload: { organizationId: a.organizationId.toString(), assetId: a._id.toString() },
        },
        now,
      );
    }
  });
}

// ---------------------------------------------------------------- reads

const listInput = z.strictObject({
  category: z.enum(['library', 'attachment', 'inbound']).optional(),
  kind: z.enum(['image', 'video', 'audio', 'document']).optional(),
  status: z.enum(['available', 'quarantined', 'rejected']).optional(),
  before: z.iso.datetime().optional(),
});

/** MEDIA-006: the media library (tenant-scoped; agents see conversation files only). */
export async function listMedia(deps: MediaDeps, input: unknown = {}) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'media.view', {
    constraints: { conversation_attachment: () => true },
  });
  const d = parse(listInput, input);
  const org = tenant.organizationId;
  const allowedCats = viewerCategories(ctx);
  if (d.category && allowedCats && !allowedCats.includes(d.category)) {
    throw new AppError('FORBIDDEN', 'You do not have permission to do this');
  }
  const cats = d.category ? [d.category] : allowedCats;
  const rows = await deps.media.MediaAsset.find({
    organizationId: org,
    status: (d.status ??
      trusted({ $in: ['pending_upload', 'quarantined', 'available', 'rejected'] })) as MediaStatus,
    ...(cats ? { category: trusted({ $in: cats }) as unknown as MediaCategory } : {}),
    ...(d.kind ? { kind: d.kind } : {}),
    ...(d.before ? { createdAt: trusted({ $lt: new Date(d.before) }) as unknown as Date } : {}),
  })
    .sort({ createdAt: -1 })
    .limit(60)
    .lean();
  const usage = await templateUsage(
    deps,
    org,
    rows.map((r) => r._id.toString()),
  );
  return {
    assets: rows.map((a) =>
      assetView(a, { canDelete: canDeleteAsset(ctx, a), usage: usage.get(a._id.toString()) ?? 0 }),
    ),
    storage: await storageUsage(deps, org),
    canUploadLibrary: tenant.role !== 'support_agent',
  };
}

export async function mediaStatus(deps: MediaDeps, assetId: string) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'media.view', {
    constraints: { conversation_attachment: () => true },
  });
  const a = await deps.media.MediaAsset.findOne({
    _id: idOf(assetId),
    organizationId: tenant.organizationId,
  }).lean();
  const cats = viewerCategories(ctx);
  if (!a || (cats && !cats.includes(a.category))) throw new AppError('NOT_FOUND', 'File not found');
  const usage = await templateUsage(deps, tenant.organizationId, [assetId]);
  return assetView(a, { canDelete: canDeleteAsset(ctx, a), usage: usage.get(assetId) ?? 0 });
}

/**
 * MEDIA-005: content for the authorized streaming route. Only `available` (scanned clean)
 * files are ever served; the type served comes from our format table, never from the upload.
 */
export async function readMediaContent(deps: MediaDeps, assetId: string) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'media.view', {
    constraints: { conversation_attachment: () => true },
  });
  const a = await deps.media.MediaAsset.findOne({
    _id: idOf(assetId),
    organizationId: tenant.organizationId,
  }).lean();
  const cats = viewerCategories(ctx);
  if (!a || (cats && !cats.includes(a.category))) throw new AppError('NOT_FOUND', 'File not found');
  if (a.status !== 'available') throw new AppError('CONFLICT', 'This file is not available');
  const data = await verifiedDownload(deps, a);
  if (!data) throw new AppError('CONFLICT', 'This file is being checked again');
  const info = FORMATS[a.ext]!;
  return { data, mime: info.mime, kind: info.kind, filename: `${stem(a.originalName)}.${a.ext}` };
}

const stem = (name: string) => name.replace(/\.[a-z0-9]{1,5}$/i, '') || 'file';

// ---------------------------------------------------------------- delete

/** MEDIA-010: reference check → tombstone → idempotent storage delete (job). */
export async function deleteMedia(deps: MediaDeps, assetId: string) {
  const ctx = currentContext();
  const id = idOf(assetId);
  const org = ctx?.tenant?.organizationId;
  const a = org
    ? await deps.media.MediaAsset.findOne({ _id: id, organizationId: org }).lean()
    : null;
  const { actor, tenant } = assertCan(ctx, 'media.delete', {
    constraints: {
      own_upload: () => !!a && ctx?.actor.kind === 'user' && a.uploadedBy === ctx.actor.userId,
    },
  });
  if (!a || a.status === 'deleted') throw new AppError('NOT_FOUND', 'File not found');
  const used = (await templateUsage(deps, tenant.organizationId, [assetId])).get(assetId) ?? 0;
  if (used > 0) {
    throw new AppError(
      'CONFLICT',
      `This file is used by ${used} template${used === 1 ? '' : 's'}. Remove it from them first.`,
    );
  }
  const queued = await deps.campaigns.Message.countDocuments({
    organizationId: tenant.organizationId,
    'media.assetId': id,
    status: 'queued',
  });
  if (queued > 0) {
    throw new AppError('CONFLICT', 'This file is waiting to be sent. Try again after it is sent.');
  }
  const now = deps.now();
  await withTxn(deps.conn, async (session) => {
    const r = await deps.media.MediaAsset.updateOne(
      { _id: id, organizationId: tenant.organizationId, version: a.version },
      {
        $set: { status: 'deleted', deletedAt: now, deletedBy: actor.userId },
        $unset: { intentExpiresAt: 1 },
        $inc: { version: 1 },
      },
      { session },
    );
    if (r.modifiedCount !== 1)
      throw new AppError('CONFLICT', 'This file changed meanwhile. Please try again.');
    await enqueue(
      deps.outbox,
      session,
      {
        type: 'media.delete',
        organizationId: tenant.organizationId,
        dedupKey: `media.delete:${id.toString()}`,
        payload: { organizationId: tenant.organizationId.toString(), assetId: id.toString() },
      },
      now,
    );
    await recordAudit(
      deps.core,
      ctx!,
      {
        action: 'media.deleted',
        target: { kind: 'media', id: id.toString() },
        diff: {
          category: a.category,
          ...(a.category === 'library' ? { name: a.originalName } : {}),
        },
      },
      session,
      now,
    );
  });
  return { ok: true as const };
}

/** Job: removes the storage object of a rejected, expired or deleted asset (retried). */
export async function deleteStoredObject(deps: MediaDeps, org: Types.ObjectId, assetId: string) {
  const a = await deps.media.MediaAsset.findOne({ _id: idOf(assetId), organizationId: org }).lean();
  if (!a || a.storageDeleted) return;
  if (!['rejected', 'expired', 'deleted'].includes(a.status)) return;
  await deps.storage.delete(a.publicId, a.resourceType);
  if (deps.storage.name !== 'mock') {
    for (const rt of RESOURCE_TYPES)
      if (rt !== a.resourceType) await deps.storage.delete(a.publicId, rt);
  }
  await deps.media.MediaAsset.updateOne(
    { _id: a._id, organizationId: org },
    { $set: { storageDeleted: true }, $inc: { version: 1 } },
  );
}

// ---------------------------------------------------------------- scanning

async function reject(deps: MediaDeps, a: MediaAssetDoc, reason: string, ctx: RequestContext) {
  const now = deps.now();
  await withTxn(deps.conn, async (session) => {
    const r = await deps.media.MediaAsset.updateOne(
      { _id: a._id, organizationId: a.organizationId, status: 'quarantined' },
      { $set: { status: 'rejected', rejectReason: reason }, $inc: { version: 1 } },
      { session },
    );
    if (r.modifiedCount !== 1) return;
    await enqueue(
      deps.outbox,
      session,
      {
        type: 'media.delete',
        organizationId: a.organizationId,
        dedupKey: `media.delete:${a._id.toString()}`,
        payload: { organizationId: a.organizationId.toString(), assetId: a._id.toString() },
      },
      now,
    );
    await recordAudit(
      deps.core,
      ctx,
      {
        action: 'media.rejected',
        target: { kind: 'media', id: a._id.toString() },
        diff: { reason },
      },
      session,
      now,
    );
    await notifyConversation(deps, session, a);
  });
}

async function notifyConversation(
  deps: MediaDeps,
  session: ClientSession | null,
  a: MediaAssetDoc,
) {
  if (!deps.realtime) return;
  const msg = await deps.campaigns.Message.findOne(
    { organizationId: a.organizationId, 'media.assetId': a._id },
    { conversationId: 1 },
    session ? { session } : {},
  ).lean();
  if (msg?.conversationId) {
    await deps.realtime(session, a.organizationId, {
      kind: 'message.status',
      conversationId: msg.conversationId,
      messageId: msg._id,
    });
  }
}

/**
 * MEDIA-003/004: download, check the real content against the declared format, then scan.
 * Fail-closed: scanner errors or storage outages keep the file quarantined and schedule a retry
 * (the maintenance sweep re-queues it); nothing is deleted for timing reasons.
 */
export async function runScan(
  deps: MediaDeps,
  org: Types.ObjectId,
  assetId: string,
  correlationId: string,
) {
  const ctx = systemTenantContext('media-scan', org, correlationId);
  await runWithContext(ctx, async () => {
    const a = await deps.media.MediaAsset.findOne({
      _id: idOf(assetId),
      organizationId: org,
    }).lean();
    if (!a || a.status !== 'quarantined') return;
    const now = deps.now();
    const retry = async (error: string) => {
      const attempts = a.scan.attempts + 1;
      const delay = Math.min(5 * 60_000 * 2 ** Math.min(attempts - 1, 4), 60 * 60_000);
      await deps.media.MediaAsset.updateOne(
        { _id: a._id, organizationId: org, status: 'quarantined' },
        {
          $set: {
            'scan.attempts': attempts,
            'scan.lastError': error.slice(0, 200),
            'scan.nextAt': new Date(now.getTime() + delay),
          },
          $inc: { version: 1 },
        },
      );
      deps.log?.warn({ assetId, attempts, error }, 'media scan deferred; file stays quarantined');
    };
    let data: Buffer;
    try {
      data = await deps.storage.download(a.publicId, a.resourceType, maxBytesFor(deps, a.ext));
    } catch (err) {
      if (isMediaProviderError(err) && !err.retryable) {
        await reject(deps, a, 'File could not be read', ctx);
        return;
      }
      await retry('storage unavailable');
      return;
    }
    if (sniffFormat(data) !== FORMATS[a.ext]?.sniff) {
      await reject(deps, a, 'File type does not match its content', ctx);
      return;
    }
    // 5h-S11: files larger than the scanner accepts are rejected, never passed or left stuck.
    if (deps.scanner.maxBytes !== undefined && data.length > deps.scanner.maxBytes) {
      await reject(deps, a, 'File too large to check for malware', ctx);
      return;
    }
    let verdict;
    try {
      verdict = await deps.scanner.scan(data);
    } catch {
      verdict = { verdict: 'error' as const, reason: 'scanner failed' };
    }
    if (verdict.verdict === 'error') {
      await retry(`scanner: ${verdict.reason}`);
      return;
    }
    if (verdict.verdict === 'infected') {
      await deps.media.MediaAsset.updateOne(
        { _id: a._id, organizationId: org, status: 'quarantined' },
        {
          $set: { 'scan.verdict': 'infected', 'scan.signature': verdict.signature, 'scan.at': now },
          $inc: { 'scan.attempts': 1, version: 1 },
        },
      );
      deps.log?.error({ assetId, malwareName: verdict.signature }, 'malware detected in upload');
      await reject(deps, a, 'Malware detected', ctx);
      return;
    }
    await withTxn(deps.conn, async (session) => {
      const r = await deps.media.MediaAsset.updateOne(
        { _id: a._id, organizationId: org, status: 'quarantined' },
        {
          $set: {
            status: 'available',
            sha256: createHash('sha256').update(data).digest('hex'),
            'scan.verdict': 'clean',
            'scan.at': now,
          },
          $unset: { 'scan.nextAt': 1, 'scan.lastError': 1 },
          $inc: { 'scan.attempts': 1, version: 1 },
        },
        { session },
      );
      if (r.modifiedCount === 1) await notifyConversation(deps, session, a);
    });
  });
}

/**
 * Every 5 minutes (MEDIA-011): expire abandoned intents, re-queue due scans, alert on files
 * waiting for a verdict for over 1 hour (never deleted for timing reasons).
 */
export async function runMediaMaintenance(deps: MediaDeps) {
  const now = deps.now();
  const correlationId = `media-maintenance:${now.getTime()}`;
  const platform: RequestContext = { actor: { kind: 'system', job: 'scheduler' }, correlationId };
  const out = { expired: 0, requeued: 0, alerted: 0, redeleted: 0, errors: 0 };
  const safe = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      out.errors++;
      deps.log?.error({ err: (err as Error).name }, 'media maintenance step failed');
    }
  };
  const cross = <T>(q: () => Promise<T>) => runWithContext(platform, q);
  const stale = await cross(() =>
    deps.media.MediaAsset.find({
      status: 'pending_upload',
      intentExpiresAt: trusted({ $lt: now }) as unknown as Date,
    })
      .setOptions({ crossTenant: 'media intent expiry' })
      .limit(200)
      .lean(),
  );
  for (const a of stale) {
    await safe(async () => {
      await runWithContext(
        systemTenantContext('media-maintenance', a.organizationId, correlationId),
        () => expireIntent(deps, a),
      );
      out.expired++;
    });
  }
  const due = await cross(() =>
    deps.media.MediaAsset.find({
      status: 'quarantined',
      'scan.nextAt': trusted({ $lte: now }) as unknown as Date,
    })
      .setOptions({ crossTenant: 'media scan retry' })
      .limit(200)
      .lean(),
  );
  for (const a of due) {
    await safe(async () => {
      await enqueue(
        deps.outbox,
        null,
        {
          type: 'media.scan',
          organizationId: a.organizationId,
          dedupKey: `media.scan:${a._id.toString()}:${a.scan.attempts}`,
          payload: { organizationId: a.organizationId.toString(), assetId: a._id.toString() },
        },
        now,
      );
      out.requeued++;
    });
  }
  // 6e review M2: a signed upload stays valid for an hour, so an object deleted while its
  // signature was live could be re-created by re-posting the same fields. Re-delete (idempotent)
  // for slightly longer than the signature lives.
  const recent = await cross(() =>
    deps.media.MediaAsset.find({
      status: trusted({ $in: ['rejected', 'expired', 'deleted'] }) as unknown as 'rejected',
      storageDeleted: true,
      updatedAt: trusted({ $gt: new Date(now.getTime() - SIGNATURE_GRACE_MS) }) as unknown as Date,
    })
      .setOptions({ crossTenant: 'media re-delete sweep' })
      .limit(200)
      .lean(),
  );
  for (const a of recent) {
    await safe(async () => {
      await runWithContext(
        systemTenantContext('media-maintenance', a.organizationId, correlationId),
        async () => {
          await deps.storage.delete(a.publicId, a.resourceType);
        },
      );
      out.redeleted++;
    });
  }
  const overdue = await cross(() =>
    deps.media.MediaAsset.find({
      status: 'quarantined',
      'scan.since': trusted({ $lt: new Date(now.getTime() - SCAN_ALERT_MS) }) as unknown as Date,
      'scan.alertedAt': trusted({ $exists: false }) as unknown as Date,
    })
      .setOptions({ crossTenant: 'media scan alert' })
      .limit(200)
      .lean(),
  );
  for (const a of overdue) {
    await safe(async () => {
      deps.log?.error(
        { alert: 'media.scan_overdue', assetId: a._id.toString(), attempts: a.scan.attempts },
        'file waiting for a malware verdict for over 1 hour',
      );
      await runWithContext(
        systemTenantContext('media-maintenance', a.organizationId, correlationId),
        () =>
          deps.media.MediaAsset.updateOne(
            { _id: a._id, organizationId: a.organizationId },
            { $set: { 'scan.alertedAt': now } },
          ),
      );
      out.alerted++;
    });
  }
  return out;
}

// ---------------------------------------------------------------- sending (MEDIA-007)

/** A file that may be sent: available, in this organization, of an allowed category and kind. */
export async function sendableAsset(
  deps: MediaDeps,
  org: Types.ObjectId,
  assetId: string,
  allowed: { categories: readonly MediaCategory[]; kinds?: readonly string[] },
) {
  if (!Types.ObjectId.isValid(assetId)) return null;
  const a = await deps.media.MediaAsset.findOne({
    _id: new Types.ObjectId(assetId),
    organizationId: org,
  }).lean();
  if (!a || a.status !== 'available' || !allowed.categories.includes(a.category)) return null;
  if (allowed.kinds && !allowed.kinds.includes(a.kind)) return null;
  return a;
}

/**
 * Provider media ID for an available asset on one number, uploaded server-side and cached
 * (30-day validity minus a day, M16). Throws PermanentJobError when the file cannot be sent.
 */
export async function providerMediaIdFor(
  deps: MediaDeps,
  org: Types.ObjectId,
  assetId: string,
  numberId: Types.ObjectId,
  acc: ProviderAccountRef,
): Promise<string> {
  const a = await deps.media.MediaAsset.findOne({
    _id: idOf(assetId),
    organizationId: org,
  }).lean();
  if (!a || a.status !== 'available') throw new PermanentJobError('media not available');
  const now = deps.now();
  const cached = a.providerMedia.find(
    (p) => p.numberId.equals(numberId) && p.expiresAt.getTime() > now.getTime() + 3600_000,
  );
  if (cached) return cached.mediaId;
  const data = await verifiedDownload(deps, a);
  if (!data) throw new PermanentJobError('media changed after its scan');
  const info = FORMATS[a.ext]!;
  const { mediaId } = await deps.provider.uploadMedia(acc, {
    data,
    mime: info.mime,
    filename: `${stem(a.originalName)}.${a.ext}`,
  });
  await deps.media.MediaAsset.updateOne(
    { _id: a._id, organizationId: org },
    { $pull: { providerMedia: { numberId } }, $inc: { version: 1 } },
  );
  await deps.media.MediaAsset.updateOne(
    { _id: a._id, organizationId: org },
    {
      $push: {
        providerMedia: {
          numberId,
          mediaId,
          expiresAt: new Date(now.getTime() + PROVIDER_MEDIA_TTL_MS),
        },
      },
    },
  );
  return mediaId;
}

// ---------------------------------------------------------------- inbound (MEDIA-008)

/**
 * Downloads inbound media right away (provider URLs live 5 minutes, IDs 7 days), stores it
 * privately and queues the scan. Idempotent per message (deterministic public ID) and per
 * provider media ID (unique index). Unsupported or oversize media is recorded, never stored.
 */
export async function ingestInboundMedia(
  deps: MediaDeps,
  org: Types.ObjectId,
  messageId: string,
  correlationId: string,
) {
  const ctx = systemTenantContext('media-ingest', org, correlationId);
  await runWithContext(ctx, async () => {
    const msg = await deps.campaigns.Message.findOne({
      _id: idOf(messageId),
      organizationId: org,
      direction: 'in',
    }).lean();
    if (!msg?.mediaId || msg.media?.assetId || msg.media?.error) return;
    const setError = (error: 'unsupported' | 'unavailable' | 'too_large') =>
      deps.campaigns.Message.updateOne(
        { _id: msg._id, organizationId: org },
        { $set: { 'media.error': error }, $inc: { version: 1 } },
      );
    const existing = await deps.media.MediaAsset.findOne({
      organizationId: org,
      'source.providerMediaId': msg.mediaId,
    }).lean();
    if (existing) {
      await linkInbound(deps, org, msg._id, existing, null);
      return;
    }
    const number = await deps.wa.WhatsAppNumber.findOne({
      _id: msg.numberId,
      organizationId: org,
    }).lean();
    if (!number) throw new PermanentJobError('number not found');
    const acc = await deps.wa.WhatsAppAccount.findOne({
      _id: number.accountId,
      organizationId: org,
    }).lean();
    const accRef = providerAccountRef(
      deps.billing?.box,
      deps.providerName,
      acc,
      number.phoneNumberId,
    );
    const cap = Math.min(KIND_MAX_BYTES.document, deps.storageMaxBytes);
    let file: { data: Buffer; mime: string; providerChecksum?: 'verified' | 'absent' };
    try {
      file = await deps.provider.downloadMedia(accRef, msg.mediaId, cap);
    } catch (err) {
      if (
        err instanceof ProviderMediaGoneError ||
        (err as Error).name === 'ProviderMediaGoneError'
      ) {
        await setError('unavailable');
        return;
      }
      if (err instanceof Error && err.message === 'media too large') {
        await setError('too_large');
        return;
      }
      throw err; // retried by the outbox
    }
    const sniffed = sniffFormat(file.data);
    const ext = (sniffed && extForSniff(sniffed)) ?? null;
    const hinted = extForMime(file.mime);
    // Office documents share container signatures: prefer the declared type when it agrees.
    const finalExt = hinted && FORMATS[hinted]?.sniff === sniffed ? hinted : ext;
    if (!finalExt || file.data.length > maxBytesFor(deps, finalExt)) {
      await setError(finalExt ? 'too_large' : 'unsupported');
      return;
    }
    const info = FORMATS[finalExt]!;
    const publicId = `${deps.env}/${org.toString()}/inbound/${msg._id.toString()}`;
    const stored = await deps.storage.put({
      publicId,
      resourceType: info.resourceType,
      format: finalExt,
      data: file.data,
    });
    const name = sanitizeFilename(msg.media?.filename ?? `${info.kind}.${finalExt}`);
    let asset: MediaAssetDoc;
    try {
      asset = (
        await deps.media.MediaAsset.create({
          organizationId: org,
          category: 'inbound',
          kind: info.kind,
          ext: finalExt,
          status: 'quarantined',
          publicId,
          resourceType: info.resourceType,
          bytes: stored.bytes,
          originalName: name,
          uploadedBy: 'system:inbound',
          scan: { attempts: 0, nextAt: deps.now(), since: deps.now() },
          providerMedia: [],
          source: {
            providerMediaId: msg.mediaId,
            messageId: msg._id,
            contactId: msg.contactId,
            // D-070: recorded for audit only; the file is quarantined and scanned regardless.
            ...(file.providerChecksum ? { providerChecksum: file.providerChecksum } : {}),
          },
        })
      ).toObject();
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
      const again = await deps.media.MediaAsset.findOne({ organizationId: org, publicId }).lean();
      if (!again) throw err;
      asset = again;
    }
    // 5h-S06: an erasure that ran meanwhile removed the message's media reference: drop the file.
    const still = await deps.campaigns.Message.findOne(
      { _id: msg._id, organizationId: org },
      { mediaId: 1 },
    ).lean();
    if (!still?.mediaId) {
      if (msg.contactId) await eraseContactMedia(deps, org, msg.contactId);
      return;
    }
    await linkInbound(deps, org, msg._id, asset, info.kind);
  });
}

async function linkInbound(
  deps: MediaDeps,
  org: Types.ObjectId,
  messageId: Types.ObjectId,
  asset: MediaAssetDoc,
  kind: string | null,
) {
  const now = deps.now();
  await withTxn(deps.conn, async (session) => {
    await deps.campaigns.Message.updateOne(
      { _id: messageId, organizationId: org, 'media.assetId': trusted({ $exists: false }) },
      {
        $set: { 'media.assetId': asset._id, 'media.kind': kind ?? asset.kind },
        $inc: { version: 1 },
      },
      { session },
    );
    if (asset.status === 'quarantined') {
      await enqueue(
        deps.outbox,
        session,
        {
          type: 'media.scan',
          organizationId: org,
          dedupKey: `media.scan:${asset._id.toString()}:0`,
          payload: { organizationId: org.toString(), assetId: asset._id.toString() },
        },
        now,
      );
    }
  });
}

// ---------------------------------------------------------------- erasure (D-026)

/** Deletes conversation files of an erased person (inbound and sent attachments). */
export async function eraseContactMedia(
  deps: MediaDeps,
  org: Types.ObjectId,
  contactId: Types.ObjectId,
) {
  const msgs = await deps.campaigns.Message.find(
    {
      organizationId: org,
      contactId,
      'media.assetId': trusted({ $exists: true }),
    },
    { media: 1 },
  ).lean();
  const ids = [...new Set(msgs.map((m) => m.media!.assetId!.toString()))];
  const fromSource = await deps.media.MediaAsset.find(
    { organizationId: org, 'source.contactId': contactId },
    { _id: 1 },
  ).lean();
  for (const s of fromSource) if (!ids.includes(s._id.toString())) ids.push(s._id.toString());
  const now = deps.now();
  for (const id of ids) {
    const a = await deps.media.MediaAsset.findOne({
      _id: new Types.ObjectId(id),
      organizationId: org,
    }).lean();
    // Library files are shared organization content, not the person's data.
    if (!a || a.category === 'library' || a.status === 'deleted') continue;
    await withTxn(deps.conn, async (session) => {
      await deps.media.MediaAsset.updateOne(
        { _id: a._id, organizationId: org },
        {
          $set: {
            status: 'deleted',
            deletedAt: now,
            deletedBy: 'system:erasure',
            originalName: 'file',
            providerMedia: [],
          },
          $unset: { intentExpiresAt: 1 },
          $inc: { version: 1 },
        },
        { session },
      );
      await enqueue(
        deps.outbox,
        session,
        {
          type: 'media.delete',
          organizationId: org,
          dedupKey: `media.delete:${a._id.toString()}`,
          payload: { organizationId: org.toString(), assetId: a._id.toString() },
        },
        now,
      );
    });
  }
  return { deleted: ids.length };
}

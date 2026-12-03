import { trusted, withTxn } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import { Types } from 'mongoose';
import { recordAudit } from '../audit';
import { assertCan } from '../authz/policy';
import { currentContext } from '../context';
import { enqueue } from '../jobs/outbox';
import { exportContactsCsv, type ContactsDeps } from './service';

/**
 * Queued import commit and export (CRM-003/012, moved off the request path in 5d). The request
 * is authorized and recorded here; the worker re-checks the requester's current membership and
 * permissions before doing the work (see jobs/handlers.ts).
 */

const EXPORTS_PER_HOUR = 10; // SEC-004
const EXPORT_LINK_MS = 15 * 60 * 1000; // CRM-012: links expire after 15 minutes
const MAX_EXPORT_BYTES = 15 * 1024 * 1024; // below MongoDB's 16 MB document limit

function oid(id: string, what: string): Types.ObjectId {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', `${what} not found`);
  return new Types.ObjectId(id);
}

function boxOf(deps: ContactsDeps) {
  if (!deps.box) throw new Error('ContactsDeps.box is required for export files');
  return deps.box;
}

function outboxOf(deps: ContactsDeps) {
  if (!deps.outbox) throw new Error('ContactsDeps.outbox is required for queued work');
  return deps.outbox;
}

/** Queues a previewed import for the worker. Returns immediately. */
export async function requestImportCommit(
  deps: ContactsDeps,
  args: { jobId: string; duplicatePolicy: 'skip' | 'update' },
) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'contacts.import');
  const jobId = oid(args.jobId, 'Import');
  const now = deps.now();
  await withTxn(deps.conn, async (session) => {
    const job = await deps.contacts.ImportJob.findOneAndUpdate(
      {
        _id: jobId,
        organizationId: tenant.organizationId,
        status: 'previewed',
        rows: trusted({ $exists: true }),
      },
      { $set: { status: 'queued', duplicatePolicy: args.duplicatePolicy } },
      { session },
    ).lean();
    if (!job) throw new AppError('NOT_FOUND', 'Import not found or already processed');
    await enqueue(
      outboxOf(deps),
      session,
      {
        type: 'contacts.import_commit',
        organizationId: tenant.organizationId,
        dedupKey: `import:${args.jobId}`,
        payload: {
          organizationId: tenant.organizationId.toString(),
          jobId: args.jobId,
          userId: actor.userId,
          mfaVerified: actor.mfaVerified,
        },
      },
      now,
    );
  });
  return { status: 'queued' as const };
}

/** Status of an import for the requesting organization (rows are never returned). */
export async function getImportJob(deps: ContactsDeps, jobId: string) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'contacts.import');
  const job = await deps.contacts.ImportJob.findOne(
    { _id: oid(jobId, 'Import'), organizationId: tenant.organizationId },
    { rows: 0 },
  ).lean();
  if (!job) throw new AppError('NOT_FOUND', 'Import not found');
  return {
    id: job._id.toString(),
    status: job.status,
    fileName: job.fileName,
    counts: job.counts,
    ...(job.failureReason ? { failureReason: job.failureReason } : {}),
  };
}

async function marketerExportEnabled(deps: ContactsDeps) {
  const ctx = currentContext();
  const org = ctx?.tenant
    ? await deps.core.Organization.findById(ctx.tenant.organizationId).lean()
    : null;
  return Boolean(org?.settings.marketerExportEnabled);
}

/** Queues a CSV export (CRM-012). At most 10 per organization per hour (SEC-004). */
export async function requestExport(deps: ContactsDeps) {
  const ctx = currentContext();
  const enabled = await marketerExportEnabled(deps);
  const { actor, tenant } = assertCan(ctx, 'contacts.export', {
    constraints: { marketer_export_enabled: () => enabled },
  });
  const now = deps.now();
  const exportId = new Types.ObjectId();
  await withTxn(deps.conn, async (session) => {
    // 5d-14: count and insert under an organization lock so concurrent requests cannot exceed
    // the limit (bumping the version makes concurrent transactions conflict and retry).
    await deps.core.Organization.updateOne(
      { _id: tenant.organizationId },
      { $inc: { version: 1 } },
      { session },
    );
    const recent = await deps.contacts.ExportJob.countDocuments({
      organizationId: tenant.organizationId,
      createdAt: trusted({ $gte: new Date(now.getTime() - 3600_000) }) as unknown as Date,
    }).session(session);
    if (recent >= EXPORTS_PER_HOUR) {
      throw new AppError('RATE_LIMITED', 'Too many exports in the last hour. Try again later.');
    }
    await deps.contacts.ExportJob.create(
      [
        {
          _id: exportId,
          organizationId: tenant.organizationId,
          status: 'queued',
          requestedBy: actor.userId,
          expiresAt: new Date(now.getTime() + 3600_000), // replaced when the file is ready
        },
      ],
      { session },
    );
    await enqueue(
      outboxOf(deps),
      session,
      {
        type: 'contacts.export',
        organizationId: tenant.organizationId,
        dedupKey: `export:${exportId.toString()}`,
        payload: {
          organizationId: tenant.organizationId.toString(),
          exportId: exportId.toString(),
          userId: actor.userId,
          mfaVerified: actor.mfaVerified,
        },
      },
      now,
    );
  });
  return { exportId: exportId.toString() };
}

/** Worker side: builds the file as the requester (permissions re-checked inside). */
export async function runExportJob(deps: ContactsDeps, exportId: string): Promise<void> {
  const ctx = currentContext();
  const orgId = ctx?.tenant?.organizationId;
  if (!orgId) throw new AppError('FORBIDDEN', 'No active organization');
  const id = oid(exportId, 'Export');
  const fail = (reason: string) =>
    deps.contacts.ExportJob.updateOne(
      { _id: id, organizationId: orgId, status: 'queued' },
      { $set: { status: 'failed', failureReason: reason.slice(0, 300) } },
    );
  let csv: string;
  try {
    csv = await exportContactsCsv(deps);
  } catch (err) {
    if (err instanceof AppError) {
      await fail(err.message);
      return;
    }
    throw err;
  }
  if (Buffer.byteLength(csv, 'utf8') > MAX_EXPORT_BYTES) {
    await fail('This export is too large. Narrow it down or contact support.');
    return;
  }
  const now = deps.now();
  const expiresAt = new Date(now.getTime() + EXPORT_LINK_MS);
  // 5d review 5d-03: the file is encrypted at rest and purged when the link expires.
  await enqueue(
    outboxOf(deps),
    null,
    {
      type: 'contacts.export_purge',
      organizationId: orgId,
      dedupKey: `export-purge:${exportId}`,
      payload: { organizationId: orgId.toString(), exportId },
      availableAt: expiresAt,
    },
    now,
  );
  await deps.contacts.ExportJob.updateOne(
    { _id: id, organizationId: orgId, status: 'queued' },
    {
      $set: {
        status: 'ready',
        file: boxOf(deps).encrypt(csv),
        rows: Math.max(0, csv.split('\n').length - 2),
        readyAt: now,
        expiresAt,
      },
    },
  );
}

/** Removes an export file once its link has expired (scheduled through the outbox). */
export async function purgeExportFile(
  deps: ContactsDeps,
  organizationId: Types.ObjectId,
  exportId: string,
) {
  await deps.contacts.ExportJob.updateOne(
    {
      _id: oid(exportId, 'Export'),
      organizationId,
      file: trusted({ $exists: true }),
    },
    { $set: { status: 'expired' }, $unset: { file: '' } },
  );
}

/** The requester's recent exports, newest first (file contents excluded). */
export async function listMyExports(deps: ContactsDeps) {
  const ctx = currentContext();
  const enabled = await marketerExportEnabled(deps);
  const { actor, tenant } = assertCan(ctx, 'contacts.export', {
    constraints: { marketer_export_enabled: () => enabled },
  });
  const now = deps.now();
  const docs = await deps.contacts.ExportJob.find(
    { organizationId: tenant.organizationId, requestedBy: actor.userId },
    { file: 0 },
  )
    .sort({ createdAt: -1 })
    .limit(5)
    .lean();
  return docs.map((d) => ({
    id: d._id.toString(),
    status: d.status === 'ready' && d.expiresAt <= now ? ('expired' as const) : d.status,
    rows: d.rows ?? 0,
    createdAt: d.createdAt,
    expiresAt: d.expiresAt,
    ...(d.failureReason ? { failureReason: d.failureReason } : {}),
  }));
}

/** Download for the requester only, while the link is valid (CRM-012). Audited. */
export async function getExportDownload(deps: ContactsDeps, exportId: string) {
  const ctx = currentContext();
  const enabled = await marketerExportEnabled(deps);
  const { actor, tenant } = assertCan(ctx, 'contacts.export', {
    constraints: { marketer_export_enabled: () => enabled },
  });
  const now = deps.now();
  const doc = await deps.contacts.ExportJob.findOne({
    _id: oid(exportId, 'Export'),
    organizationId: tenant.organizationId,
    requestedBy: actor.userId,
  }).lean();
  if (!doc || doc.status !== 'ready' || !doc.file)
    throw new AppError('NOT_FOUND', 'Export not found');
  if (doc.expiresAt <= now) throw new AppError('NOT_FOUND', 'This download link has expired');
  await withTxn(deps.conn, (session) =>
    recordAudit(
      deps.core,
      ctx!,
      { action: 'contacts.export_downloaded', target: { kind: 'export_job', id: exportId } },
      session,
      now,
    ),
  );
  return {
    csv: boxOf(deps).decryptString(doc.file),
    fileName: `contacts-${doc.createdAt.toISOString().slice(0, 10)}.csv`,
  };
}

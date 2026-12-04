import { trusted } from '@spectra/database';
import {
  noticeText,
  PermanentEmailError,
  renderNoticeEmail,
  type EmailSender,
  type OutgoingEmail,
} from '@spectra/email';
import { AppError } from '@spectra/shared-types';
import { Types, type ClientSession } from 'mongoose';
import { currentContext, runWithContext, systemTenantContext } from '../context';
import { enqueue, PermanentJobError, type OutboxModel } from '../jobs/outbox';
import type { CoreModels } from '../models';
import type { Role } from '../authz/roles';
import type { SecretBox } from '../secret-box';
import type { NotificationModels } from './models';

/**
 * Notifications (NOTIF-001/002, FS-46, ADR-007). An event is queued in the transaction that
 * causes it; the worker turns it into one in-app row per recipient and one email job per row.
 * Email jobs retry with backoff and end in the dead-letter state (operator replay) instead of
 * blocking the flow that raised them. Recipients are re-resolved at send time.
 */

/** Looks up a user's registered email address (identity lives outside this package). */
export interface IdentityDirectory {
  emailOf(userId: string): Promise<string | null>;
}

export interface NotifyDeps {
  core: CoreModels;
  n: NotificationModels;
  outbox: OutboxModel;
  now: () => Date;
  directory?: IdentityDirectory;
  email?: { sender: EmailSender; brand: string; baseUrl: string };
  /** Decrypts queued auth emails (their links carry tokens). */
  box?: SecretBox;
  log?: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
}

const BILLING: readonly Role[] = ['organization_owner', 'organization_admin', 'billing_manager'];
const CAMPAIGN: readonly Role[] = ['organization_owner', 'organization_admin', 'marketer'];
const OWNERS: readonly Role[] = ['organization_owner'];

/** Who receives which kind (least exposure: only the roles that can act on it). */
export function audienceOf(kind: string): readonly Role[] {
  if (kind.startsWith('campaign_')) return CAMPAIGN;
  if (kind === 'owner_notice') return OWNERS;
  return BILLING;
}

/** Maps a queued `billing.notify` payload to a catalogue kind and string data. */
export function noticeFromBillingEvent(p: Record<string, unknown>): {
  kind: string;
  data: Record<string, string>;
} {
  const s = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
  const kind = s(p.kind);
  if (
    kind.startsWith('subscription_') &&
    kind !== 'subscription_renewal_reminder' &&
    kind !== 'subscription_credited'
  )
    return { kind: 'subscription_state', data: { state: kind.slice('subscription_'.length) } };
  const data: Record<string, string> = {};
  for (const k of ['availablePaise', 'days', 'reason', 'code', 'campaignId', 'name']) {
    const v = s(p[k]);
    if (v) data[k] = v;
  }
  return { kind, data };
}

/** Queues an organization notice (in the caller's transaction when a session is given). */
export async function queueNotice(
  outbox: OutboxModel,
  session: ClientSession | null,
  ev: {
    organizationId: Types.ObjectId;
    kind: string;
    data?: Record<string, string>;
    dedupKey: string;
  },
  now: Date,
) {
  await enqueue(
    outbox,
    session,
    {
      type: 'notify.dispatch',
      organizationId: ev.organizationId,
      dedupKey: `notice:${ev.dedupKey}`,
      payload: {
        organizationId: ev.organizationId.toString(),
        kind: ev.kind,
        data: ev.data ?? {},
      },
    },
    now,
  );
}

/** Queues an account email to one user (security notices; no in-app row). */
export async function queueAccountEmail(
  outbox: OutboxModel,
  session: ClientSession | null,
  ev: { userId: string; kind: string; data?: Record<string, string>; dedupKey: string },
  now: Date,
) {
  await enqueue(
    outbox,
    session,
    {
      type: 'email.account',
      dedupKey: `account-email:${ev.dedupKey}`,
      payload: { userId: ev.userId, kind: ev.kind, data: ev.data ?? {} },
    },
    now,
  );
}

/**
 * Queues an already rendered email whose link carries a token (verification, reset,
 * invitation), encrypted at rest. Used when the direct send failed (FS-46); dropped after
 * the link expires.
 */
export async function queueSealedEmail(
  deps: Pick<NotifyDeps, 'outbox' | 'box' | 'now'>,
  msg: OutgoingEmail,
  expiresAt: Date,
) {
  if (!deps.box) throw new Error('email encryption is not configured');
  await enqueue(
    deps.outbox,
    null,
    {
      type: 'email.sealed',
      dedupKey: `sealed-email:${msg.idempotencyKey}`,
      payload: {
        sealed: deps.box.encrypt(JSON.stringify(msg)),
        expiresAt: expiresAt.toISOString(),
        kind: msg.kind,
      },
    },
    deps.now(),
  );
}

const dataOf = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (typeof x === 'string') out[k] = x.slice(0, 1000);
    }
  }
  return out;
};

/** Worker: one in-app row per current recipient, plus one email job per row (idempotent). */
export async function dispatchNotice(
  deps: NotifyDeps,
  ev: {
    organizationId: Types.ObjectId;
    kind: string;
    data: unknown;
    eventKey: string;
    correlationId: string;
  },
): Promise<number> {
  const org = ev.organizationId;
  const ctx = systemTenantContext('notifications', org, ev.correlationId);
  const text = noticeText(ev.kind, dataOf(ev.data));
  return runWithContext(ctx, async () => {
    const members = await deps.core.Membership.find({
      organizationId: org,
      status: 'active',
      role: trusted({ $in: [...audienceOf(ev.kind)] }) as unknown as Role,
    }).lean();
    const now = deps.now();
    for (const m of members) {
      const key = { organizationId: org, userId: m.userId, dedupKey: ev.eventKey };
      await deps.n.Notification.updateOne(
        key,
        {
          $setOnInsert: {
            kind: ev.kind,
            title: text.title,
            body: text.body,
            link: text.link,
            createdAt: now,
            email: { state: 'pending' },
          },
        },
        { upsert: true },
      );
      const row = await deps.n.Notification.findOne(key, { _id: 1, email: 1 }).lean();
      if (row?.email.state === 'pending') {
        await enqueue(
          deps.outbox,
          null,
          {
            type: 'email.notification',
            organizationId: org,
            dedupKey: `email:notification:${row._id.toString()}`,
            payload: { organizationId: org.toString(), notificationId: row._id.toString() },
          },
          now,
        );
      }
    }
    return members.length;
  });
}

async function deliver(deps: NotifyDeps, msg: Omit<OutgoingEmail, 'to'>, userId: string) {
  if (!deps.email || !deps.directory) throw new Error('email delivery is not configured');
  const to = await deps.directory.emailOf(userId);
  if (!to) return 'skipped' as const;
  try {
    await deps.email.sender.send({ ...msg, to });
    return 'sent' as const;
  } catch (err) {
    if (err instanceof PermanentEmailError) return 'failed' as const;
    throw err; // transient: the outbox retries, then dead-letters (FS-46)
  }
}

/** Worker: emails one notification row (skipped when the member left or has no address). */
export async function sendNotificationEmail(
  deps: NotifyDeps,
  organizationId: Types.ObjectId,
  notificationId: string,
  correlationId: string,
) {
  if (!Types.ObjectId.isValid(notificationId)) throw new PermanentJobError('bad notificationId');
  const ctx = systemTenantContext('notifications', organizationId, correlationId);
  await runWithContext(ctx, async () => {
    const n = await deps.n.Notification.findOne({
      organizationId,
      _id: new Types.ObjectId(notificationId),
    }).lean();
    if (!n || n.email.state !== 'pending') return;
    const member = await deps.core.Membership.exists({
      organizationId,
      userId: n.userId,
      status: 'active',
      // 6a-S08: still in a role that receives this kind of notice.
      role: trusted({ $in: [...audienceOf(n.kind)] }),
    } as never);
    let state: 'sent' | 'skipped' | 'failed' = 'skipped';
    if (member && deps.email) {
      const e = renderNoticeEmail(n, deps.email);
      state = await deliver(
        deps,
        { ...e, kind: n.kind, idempotencyKey: `notification:${n._id.toString()}` },
        n.userId,
      );
    } else if (member) {
      throw new Error('email delivery is not configured');
    }
    await deps.n.Notification.updateOne(
      { organizationId, _id: n._id, 'email.state': 'pending' },
      { $set: { email: { state, at: deps.now() } } },
    );
    if (state === 'failed') throw new PermanentJobError('email rejected by the provider');
  });
}

/** Worker: an account email (security notices) rendered from the catalogue. */
export async function sendAccountEmail(
  deps: NotifyDeps,
  p: Record<string, unknown>,
  eventId: string,
) {
  const userId = typeof p.userId === 'string' ? p.userId : '';
  const kind = typeof p.kind === 'string' ? p.kind : '';
  if (!userId || !kind) throw new PermanentJobError('bad payload');
  if (!deps.email) throw new Error('email delivery is not configured');
  const e = renderNoticeEmail(noticeText(kind, dataOf(p.data)), deps.email);
  const state = await deliver(deps, { ...e, kind, idempotencyKey: `account:${eventId}` }, userId);
  if (state === 'failed') throw new PermanentJobError('email rejected by the provider');
}

/** Worker: a queued token-bearing email; dropped (not sent) once its link has expired. */
export async function sendSealedEmail(deps: NotifyDeps, p: Record<string, unknown>) {
  if (!deps.box || !deps.email) throw new Error('email delivery is not configured');
  const expiresAt = typeof p.expiresAt === 'string' ? new Date(p.expiresAt) : new Date(0);
  if (!(expiresAt.getTime() > deps.now().getTime())) {
    deps.log?.warn({ kind: p.kind }, 'queued email dropped: its link expired');
    return;
  }
  let msg: OutgoingEmail;
  try {
    msg = JSON.parse(deps.box.decryptString(String(p.sealed))) as OutgoingEmail;
  } catch {
    throw new PermanentJobError('unreadable queued email');
  }
  try {
    await deps.email.sender.send(msg);
  } catch (err) {
    if (err instanceof PermanentEmailError) throw new PermanentJobError('email rejected');
    throw err;
  }
}

// ---------------------------------------------------------------- notification centre (NOTIF-002)

function me() {
  const ctx = currentContext();
  if (!ctx || ctx.actor.kind !== 'user') throw new AppError('UNAUTHENTICATED', 'Sign in required');
  if (!ctx.tenant) throw new AppError('FORBIDDEN', 'No active organization');
  return { org: ctx.tenant.organizationId, userId: ctx.actor.userId };
}

export async function listMyNotifications(
  deps: Pick<NotifyDeps, 'n'>,
  opts: { limit?: number } = {},
) {
  const { org, userId } = me();
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 100);
  const rows = await deps.n.Notification.find({ organizationId: org, userId })
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();
  return rows.map((r) => ({
    id: r._id.toString(),
    kind: r.kind,
    title: r.title,
    body: r.body,
    link: r.link,
    read: !!r.readAt,
    createdAt: r.createdAt.toISOString(),
  }));
}

export async function unreadNotificationCount(deps: Pick<NotifyDeps, 'n'>) {
  const { org, userId } = me();
  return deps.n.Notification.countDocuments({
    organizationId: org,
    userId,
    readAt: trusted({ $exists: false }) as unknown as Date,
  });
}

/** Marks one of the caller's notifications read and returns its (app-relative) link. */
export async function markNotificationRead(
  deps: Pick<NotifyDeps, 'n' | 'now'>,
  notificationId: string,
) {
  const { org, userId } = me();
  if (typeof notificationId !== 'string' || !Types.ObjectId.isValid(notificationId))
    throw new AppError('NOT_FOUND', 'Notification not found');
  const n = await deps.n.Notification.findOneAndUpdate(
    { organizationId: org, userId, _id: new Types.ObjectId(notificationId) },
    { $set: { readAt: deps.now() } },
    { projection: { link: 1 } },
  ).lean();
  if (!n) throw new AppError('NOT_FOUND', 'Notification not found');
  // 6a-S07: same-site paths only; a backslash can make a browser read the path as a host.
  const safe = /^\/(?![/\\])[^\\]*$/.test(n.link);
  return { link: safe ? n.link : '/app' };
}

export async function markAllNotificationsRead(deps: Pick<NotifyDeps, 'n' | 'now'>) {
  const { org, userId } = me();
  const r = await deps.n.Notification.updateMany(
    { organizationId: org, userId, readAt: trusted({ $exists: false }) },
    { $set: { readAt: deps.now() } },
  );
  return { updated: r.modifiedCount };
}

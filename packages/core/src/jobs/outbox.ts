import { trusted } from '@spectra/database';
import { Schema, type ClientSession, type Connection, type Model, type Types } from 'mongoose';

/**
 * Transactional outbox (MSG-004, LLD §7.1, ADR-013). Business changes write an event in the same
 * transaction; the worker claims due events with a lease and runs the handler. MongoDB is the
 * source of truth for pending work. In 5d the worker polls MongoDB directly; BullMQ fan-out is
 * added when Redis is provisioned (it adds throughput and fairness, not correctness).
 * Handlers must be idempotent: a lease can expire and an event can run twice.
 */

export interface OutboxEventDoc {
  _id: Types.ObjectId;
  organizationId?: Types.ObjectId;
  type: string;
  payload: Record<string, unknown>;
  dedupKey: string;
  status: 'pending' | 'dispatched' | 'done' | 'dead';
  availableAt: Date;
  leaseUntil?: Date;
  attempts: number;
  /**
   * 5i-B01: operator replays of a dead event. Attempts are never reset, so handlers that guard on
   * `attempts > 1` (an earlier try may have reached the provider) stay safe; each replay grants
   * another `maxAttempts` tries.
   */
  replays?: number;
  lastError?: string;
  doneAt?: Date;
  createdAt: Date;
}

export type OutboxModel = Model<OutboxEventDoc>;

function outboxSchema() {
  const s = new Schema<OutboxEventDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId },
      type: { type: String, required: true },
      payload: { type: Schema.Types.Mixed, required: true },
      dedupKey: { type: String, required: true },
      status: { type: String, enum: ['pending', 'dispatched', 'done', 'dead'], required: true },
      availableAt: { type: Date, required: true },
      leaseUntil: { type: Date },
      attempts: { type: Number, required: true, default: 0 },
      replays: { type: Number },
      lastError: { type: String, maxlength: 500 },
      doneAt: { type: Date },
    },
    {
      timestamps: { createdAt: true, updatedAt: false },
      versionKey: false,
      strict: 'throw',
      collection: 'outbox_events',
    },
  );
  s.index({ dedupKey: 1 }, { unique: true });
  s.index({ status: 1, availableAt: 1 });
  s.index({ doneAt: 1 }, { expireAfterSeconds: 7 * 24 * 3600 }); // cleanup of finished events
  return s;
}

export function registerOutboxModel(conn: Connection): OutboxModel {
  return (
    (conn.models.OutboxEvent as OutboxModel | undefined) ??
    conn.model<OutboxEventDoc>('OutboxEvent', outboxSchema())
  );
}

/** Writes an event inside the caller's transaction; a repeated dedupKey is a no-op. */
export async function enqueue(
  outbox: OutboxModel,
  session: ClientSession | null,
  ev: {
    type: string;
    payload: Record<string, unknown>;
    dedupKey: string;
    organizationId?: Types.ObjectId;
    availableAt?: Date;
  },
  now: Date,
): Promise<void> {
  await outbox.updateOne(
    { dedupKey: ev.dedupKey },
    {
      $setOnInsert: {
        type: ev.type,
        payload: ev.payload,
        ...(ev.organizationId ? { organizationId: ev.organizationId } : {}),
        status: 'pending',
        availableAt: ev.availableAt ?? now,
        attempts: 0,
      },
    },
    { upsert: true, ...(session ? { session } : {}) },
  );
}

/** Thrown by a handler when retrying cannot help (bad payload, missing object). */
export class PermanentJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentJobError';
  }
}

/**
 * Error text safe to store and log (5d review 5d-09): database driver errors carry key values
 * (e.g. duplicate-key messages), so only their name and code are kept.
 */
export function safeErrorText(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown error';
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'number' || /^Mongo/.test(err.name)) {
    const shown = typeof code === 'number' || typeof code === 'string' ? ` (code ${code})` : '';
    return `${err.name}${shown}`;
  }
  return `${err.name}: ${err.message}`.slice(0, 500);
}

export type JobHandler = (payload: Record<string, unknown>, ev: OutboxEventDoc) => Promise<void>;

export interface RunOptions {
  limit?: number;
  leaseMs?: number;
  maxAttempts?: number;
  onError?: (info: {
    type: string;
    eventId: string;
    attempts: number;
    dead: boolean;
    err: unknown;
  }) => void;
}

/**
 * Claims and runs due events one at a time (lease = at-least-once). Returns how many ran.
 * Failures back off exponentially (2^n s, max 5 min); after `maxAttempts` the event is `dead`
 * and must be replayed by an operator (LLD §7.2 DLQ).
 */
export async function runDueEvents(
  outbox: OutboxModel,
  handlers: Readonly<Record<string, JobHandler>>,
  now: () => Date,
  opts: RunOptions = {},
): Promise<{ ran: number; failed: number }> {
  const limit = opts.limit ?? 50;
  const leaseMs = opts.leaseMs ?? 60_000;
  const maxAttempts = opts.maxAttempts ?? 8;
  let ran = 0;
  let failed = 0;
  for (let i = 0; i < limit; i++) {
    const t = now();
    const leaseUntil = new Date(t.getTime() + leaseMs);
    const ev = await outbox
      .findOneAndUpdate(
        {
          $or: [
            { status: 'pending', availableAt: trusted({ $lte: t }) },
            { status: 'dispatched', leaseUntil: trusted({ $lt: t }) },
          ],
        },
        { $set: { status: 'dispatched', leaseUntil }, $inc: { attempts: 1 } },
        { sort: { availableAt: 1 }, returnDocument: 'after' },
      )
      .lean();
    if (!ev) break;
    ran++;
    const handler = handlers[ev.type];
    // 5d review 5d-08: renew the lease while the handler runs, so a long job (a large import)
    // is not re-dispatched to another worker. Every write is fenced on the current lease.
    let lease = leaseUntil;
    const heartbeat = setInterval(
      () => {
        const next = new Date(now().getTime() + leaseMs);
        void outbox
          .updateOne(
            { _id: ev._id, status: 'dispatched', leaseUntil: lease },
            { $set: { leaseUntil: next } },
          )
          .then((r) => {
            if (r.modifiedCount === 1) lease = next;
          })
          .catch(() => undefined);
      },
      Math.max(1000, Math.floor(leaseMs / 3)),
    );
    try {
      if (!handler) throw new PermanentJobError(`no handler for ${ev.type}`);
      await handler(ev.payload, ev);
      clearInterval(heartbeat);
      await outbox.updateOne(
        { _id: ev._id, status: 'dispatched', leaseUntil: lease },
        { $set: { status: 'done', doneAt: now() }, $unset: { leaseUntil: '', lastError: '' } },
      );
    } catch (err) {
      clearInterval(heartbeat);
      failed++;
      const dead =
        err instanceof PermanentJobError || ev.attempts >= maxAttempts * (1 + (ev.replays ?? 0));
      const message = safeErrorText(err);
      const backoff = Math.min(300_000, 1000 * 2 ** ev.attempts);
      await outbox.updateOne(
        { _id: ev._id, status: 'dispatched', leaseUntil: lease },
        {
          $set: {
            status: dead ? 'dead' : 'pending',
            availableAt: new Date(now().getTime() + backoff),
            lastError: message.slice(0, 500),
          },
          $unset: { leaseUntil: '' },
        },
      );
      opts.onError?.({
        type: ev.type,
        eventId: ev._id.toString(),
        attempts: ev.attempts,
        dead,
        err,
      });
    }
  }
  return { ran, failed };
}

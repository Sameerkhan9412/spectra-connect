import { isDuplicateKeyError, trusted } from '@spectra/database';
import { Schema, type Connection, type Model } from 'mongoose';

/**
 * Shared limits in MongoDB (6c, D-074: no Redis). Every web and worker process sees the same
 * counters, so a limit holds across instances, restarts and deployments. Each operation is one
 * atomic document update; documents expire through TTL indexes.
 *
 * Not tenant data: keys are opaque strings built by callers (for example `heavy:<userId>`), and
 * nothing here is read back into a tenant's view. Money is never involved (MongoDB transactions
 * and the ledger remain the only financial record).
 */

export interface RateCounterDoc {
  /** `<key>|<window start ms>` */
  _id: string;
  count: number;
  expiresAt: Date;
}

export interface StreamSlotDoc {
  /** `<owner key>#<slot number>` */
  _id: string;
  holder: string;
  expiresAt: Date;
}

export interface RateLimitModels {
  RateCounter: Model<RateCounterDoc>;
  StreamSlot: Model<StreamSlotDoc>;
}

const opts = { versionKey: false as const, strict: 'throw' as const };

export function registerRateLimitModels(conn: Connection): RateLimitModels {
  if (conn.models.RateCounter && conn.models.StreamSlot) {
    return {
      RateCounter: conn.models.RateCounter as Model<RateCounterDoc>,
      StreamSlot: conn.models.StreamSlot as Model<StreamSlotDoc>,
    };
  }
  const counter = new Schema<RateCounterDoc>(
    {
      _id: { type: String, required: true, maxlength: 300 },
      count: { type: Number, required: true },
      expiresAt: { type: Date, required: true },
    },
    { ...opts, collection: 'rate_counters' },
  );
  counter.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  const slot = new Schema<StreamSlotDoc>(
    {
      _id: { type: String, required: true, maxlength: 300 },
      holder: { type: String, required: true, maxlength: 64 },
      expiresAt: { type: Date, required: true },
    },
    { ...opts, collection: 'stream_slots' },
  );
  slot.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  return {
    RateCounter: conn.model<RateCounterDoc>('RateCounter', counter),
    StreamSlot: conn.model<StreamSlotDoc>('StreamSlot', slot),
  };
}

const KEY = /^[A-Za-z0-9:_.-]{1,200}$/;
function checkKey(key: string): void {
  if (!KEY.test(key)) throw new Error('invalid rate-limit key');
}

export interface TakeResult {
  allowed: boolean;
  /** Requests counted in this window, including this one. */
  count: number;
  /** When the current window ends. */
  resetAt: Date;
}

/**
 * Fixed-window counter shared by all processes: counts this request and says whether it is
 * within `limit` for the current window. One atomic upsert; a concurrent first insert that loses
 * the race (duplicate key) is retried once as a plain increment.
 */
export async function takeShared(
  m: RateLimitModels,
  key: string,
  limit: number,
  windowMs: number,
  now: Date,
): Promise<TakeResult> {
  checkKey(key);
  const start = Math.floor(now.getTime() / windowMs) * windowMs;
  const resetAt = new Date(start + windowMs);
  const id = `${key}|${start}`;
  const update = {
    $inc: { count: 1 },
    // Kept a little past the window so clock skew between processes cannot reopen it early.
    $setOnInsert: { expiresAt: new Date(resetAt.getTime() + 60_000) },
  };
  let doc: RateCounterDoc | null;
  try {
    doc = await m.RateCounter.findOneAndUpdate({ _id: id }, update, {
      upsert: true,
      new: true,
    }).lean();
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    doc = await m.RateCounter.findOneAndUpdate(
      { _id: id },
      { $inc: { count: 1 } },
      { new: true },
    ).lean();
  }
  const count = doc?.count ?? Number.MAX_SAFE_INTEGER;
  return { allowed: count <= limit, count, resetAt };
}

/**
 * Waits until the shared per-second budget for `key` allows one more action (6c: the WhatsApp
 * per-number send rate, WA-011, holds across all workers). Gives up after `maxWaitMs` and
 * returns false, so a caller never blocks indefinitely.
 */
export async function paceShared(
  m: RateLimitModels,
  key: string,
  perSecond: number,
  now: () => Date,
  sleep: (ms: number) => Promise<void>,
  maxWaitMs = 30_000,
): Promise<boolean> {
  const started = now().getTime();
  for (;;) {
    const t = now();
    const r = await takeShared(m, key, Math.max(1, Math.floor(perSecond)), 1000, t);
    if (r.allowed) return true;
    if (t.getTime() - started > maxWaitMs) return false;
    await sleep(Math.max(5, r.resetAt.getTime() - t.getTime()));
  }
}

export interface SlotLease {
  slotId: string;
  holder: string;
}

/**
 * Takes one of `max` slots for an owner (6c: open realtime streams per user across all web
 * processes). Each slot is a document; taking a free or expired slot is one atomic write, so
 * concurrent requests can never hold more than `max` slots. A crashed process's slots free
 * themselves when their lease expires.
 */
export async function acquireSlot(
  m: RateLimitModels,
  ownerKey: string,
  max: number,
  ttlMs: number,
  holder: string,
  now: Date,
): Promise<SlotLease | null> {
  checkKey(ownerKey);
  const expiresAt = new Date(now.getTime() + ttlMs);
  for (let i = 0; i < max; i++) {
    const slotId = `${ownerKey}#${i}`;
    try {
      await m.StreamSlot.create({ _id: slotId, holder, expiresAt });
      return { slotId, holder };
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
    }
    const taken = await m.StreamSlot.findOneAndUpdate(
      { _id: slotId, expiresAt: trusted({ $lte: now }) as unknown as Date },
      { $set: { holder, expiresAt } },
      { new: true },
    ).lean();
    if (taken?.holder === holder) return { slotId, holder };
  }
  return null;
}

/** Extends a held slot. Returns false when the lease was lost (expired and taken by another). */
export async function renewSlot(
  m: RateLimitModels,
  lease: SlotLease,
  ttlMs: number,
  now: Date,
): Promise<boolean> {
  const r = await m.StreamSlot.updateOne(
    { _id: lease.slotId, holder: lease.holder },
    { $set: { expiresAt: new Date(now.getTime() + ttlMs) } },
  );
  return r.matchedCount === 1;
}

/** Frees a held slot (only if this holder still has it). */
export async function releaseSlot(m: RateLimitModels, lease: SlotLease): Promise<void> {
  await m.StreamSlot.deleteOne({ _id: lease.slotId, holder: lease.holder });
}

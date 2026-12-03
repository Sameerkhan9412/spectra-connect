import { createHmac } from 'node:crypto';
import type { Db } from 'mongodb';

/**
 * Per-account brute-force protection (AUTH-003; 5a F9, 5b R1/R7). Keyed by an HMAC of the
 * normalised email (no email stored, same behaviour for unknown accounts). Each attempt is
 * reserved atomically *before* the password is checked, so concurrent attempts cannot all
 * slip under the limit; a success clears the counter, a non-credential error refunds it.
 * Defaults: progressive delay after 5 attempts within 15 min; 15-minute lock after 10.
 */
export const LOCKOUT_POLICY = {
  windowMs: 15 * 60 * 1000,
  delayAfter: 5,
  lockAfter: 10,
  lockMs: 15 * 60 * 1000,
  maxDelayMs: 5_000,
} as const;

interface AttemptDoc {
  _id: string;
  failures: number;
  windowStart: Date;
  lockedUntil?: Date;
}

const COLLECTION = 'login_attempts';

export function lockoutKey(tokenKey: string, email: string): string {
  return createHmac('sha256', tokenKey).update(email.trim().toLowerCase()).digest('hex');
}

/**
 * Atomically counts this attempt and returns whether it may proceed. `failures` before
 * this attempt decides the delay; reaching the limit sets a lock.
 */
export async function reserveAttempt(
  db: Db,
  key: string,
  now: Date,
): Promise<{ locked: boolean; delayMs: number }> {
  const col = db.collection<AttemptDoc>(COLLECTION);
  const existing = await col.findOne({ _id: key });
  if (existing?.lockedUntil && existing.lockedUntil > now) return { locked: true, delayMs: 0 };
  // Start a fresh window when the old one expired.
  if (existing && now.getTime() - existing.windowStart.getTime() > LOCKOUT_POLICY.windowMs) {
    await col.updateOne(
      { _id: key, windowStart: existing.windowStart },
      { $set: { failures: 0, windowStart: now }, $unset: { lockedUntil: '' } },
    );
  }
  const after = await col.findOneAndUpdate(
    { _id: key },
    { $inc: { failures: 1 }, $setOnInsert: { windowStart: now } },
    { upsert: true, returnDocument: 'after' },
  );
  const attempts = after?.failures ?? 1;
  if (attempts > LOCKOUT_POLICY.lockAfter) {
    await col.updateOne(
      { _id: key, lockedUntil: { $exists: false } },
      { $set: { lockedUntil: new Date(now.getTime() + LOCKOUT_POLICY.lockMs) } },
    );
    return { locked: true, delayMs: 0 };
  }
  const over = attempts - LOCKOUT_POLICY.delayAfter;
  return {
    locked: false,
    delayMs: over > 0 ? Math.min(over * 1000, LOCKOUT_POLICY.maxDelayMs) : 0,
  };
}

/** Successful authentication: clear the counter. */
export async function recordSuccess(db: Db, key: string): Promise<void> {
  await db.collection<AttemptDoc>(COLLECTION).deleteOne({ _id: key });
}

/** The attempt ended for a reason other than wrong credentials (e.g. unverified email): refund it. */
export async function refundAttempt(db: Db, key: string): Promise<void> {
  await db
    .collection<AttemptDoc>(COLLECTION)
    .updateOne({ _id: key, failures: { $gt: 0 } }, { $inc: { failures: -1 } });
}

import { createHmac } from 'node:crypto';
import type { Db } from 'mongodb';

/**
 * Per-account brute-force protection (AUTH-003, 5a review F9). Keyed by an HMAC of the
 * normalised email, so it applies equally to existing and non-existing accounts (no
 * enumeration) and stores no email address. Defaults: progressive delay after 5 failures
 * within 15 min; 15-minute lock after 10 failures.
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

export async function checkLockout(
  db: Db,
  key: string,
  now: Date,
): Promise<{ locked: boolean; delayMs: number }> {
  const doc = await db.collection<AttemptDoc>(COLLECTION).findOne({ _id: key });
  if (!doc) return { locked: false, delayMs: 0 };
  if (doc.lockedUntil && doc.lockedUntil > now) return { locked: true, delayMs: 0 };
  if (now.getTime() - doc.windowStart.getTime() > LOCKOUT_POLICY.windowMs)
    return { locked: false, delayMs: 0 };
  const over = doc.failures - LOCKOUT_POLICY.delayAfter + 1;
  return {
    locked: false,
    delayMs: over > 0 ? Math.min(over * 1000, LOCKOUT_POLICY.maxDelayMs) : 0,
  };
}

export async function recordFailure(db: Db, key: string, now: Date): Promise<void> {
  const col = db.collection<AttemptDoc>(COLLECTION);
  const windowStartLimit = new Date(now.getTime() - LOCKOUT_POLICY.windowMs);
  // Reset an expired window, then count atomically.
  await col.updateOne(
    { _id: key, windowStart: { $lt: windowStartLimit } },
    { $set: { failures: 0, windowStart: now }, $unset: { lockedUntil: '' } },
  );
  const updated = await col.findOneAndUpdate(
    { _id: key },
    { $inc: { failures: 1 }, $setOnInsert: { windowStart: now } },
    { upsert: true, returnDocument: 'after' },
  );
  if (updated && updated.failures >= LOCKOUT_POLICY.lockAfter) {
    await col.updateOne(
      { _id: key },
      { $set: { lockedUntil: new Date(now.getTime() + LOCKOUT_POLICY.lockMs) } },
    );
  }
}

export async function recordSuccess(db: Db, key: string): Promise<void> {
  await db.collection<AttemptDoc>(COLLECTION).deleteOne({ _id: key });
}

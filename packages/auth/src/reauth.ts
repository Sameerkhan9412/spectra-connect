import { symmetricDecrypt } from 'better-auth/crypto';
import { ObjectId, type Db } from 'mongodb';
import { lockoutKey, recordSuccess, reserveAttempt } from './lockout';
import { verifyPassword } from './password';
import { matchTotpStep } from './totp';

export type ReauthResult = { ok: true } | { ok: false; locked: boolean };

/**
 * Re-authentication for sensitive actions (AUTH-010): password, plus a current TOTP code
 * when two-factor authentication is enabled. Shares the per-account lockout with sign-in
 * (5b R1) and accepts each TOTP time step at most once per user (5b R8). Failures never
 * reveal which factor was wrong.
 */
export async function verifyReauthentication(args: {
  db: Db;
  authSecret: string;
  tokenKey: string;
  userId: string;
  password: string;
  totpCode?: string;
  now?: number;
}): Promise<ReauthResult> {
  if (!ObjectId.isValid(args.userId)) return { ok: false, locked: false };
  const now = args.now ?? Date.now();
  const userId = new ObjectId(args.userId);
  const user = await args.db.collection('user').findOne({ _id: userId });
  if (!user || typeof user.email !== 'string') return { ok: false, locked: false };

  const key = lockoutKey(args.tokenKey, user.email);
  const attempt = await reserveAttempt(args.db, key, new Date(now));
  if (attempt.locked) return { ok: false, locked: true };

  const account = await args.db.collection('account').findOne({ userId, providerId: 'credential' });
  const hash = typeof account?.password === 'string' ? account.password : '';
  const passwordOk = await verifyPassword({ hash, password: args.password });

  let totpOk = true;
  if (user.twoFactorEnabled) {
    totpOk = false;
    const record = await args.db.collection('twoFactor').findOne({ userId });
    if (record && typeof record.secret === 'string' && args.totpCode) {
      const secret = await symmetricDecrypt({ key: args.authSecret, data: record.secret });
      const step = matchTotpStep(Buffer.from(secret, 'utf8'), args.totpCode, now);
      if (step !== null && passwordOk) {
        // Single use: atomically record the step only if it is newer than the last accepted one.
        // An existing document with an equal/newer step makes the upsert collide (duplicate key).
        try {
          await args.db
            .collection<{ _id: ObjectId; lastStep: number }>('reauth_totp_steps')
            .updateOne(
              { _id: userId, lastStep: { $lt: step } },
              { $set: { lastStep: step } },
              { upsert: true },
            );
          totpOk = true;
        } catch (err) {
          if ((err as { code?: number }).code !== 11000) throw err;
        }
      }
    }
  }

  if (passwordOk && totpOk) {
    await recordSuccess(args.db, key);
    return { ok: true };
  }
  return { ok: false, locked: false };
}

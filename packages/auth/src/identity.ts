import { ObjectId, type Db } from 'mongodb';

/**
 * Identity-store operations for owner two-factor recovery (AUTH-012, D-059) and account
 * notices. Nothing here returns a password hash, two-factor secret or backup code.
 */

interface ReenrolDoc {
  _id: string;
  recoveryId: string;
  resetAt: Date;
  reenrolledAt?: Date;
}

const REENROL = 'mfa_reenrolment';

export function createIdentityAdmin(db: Db, now: () => Date = () => new Date()) {
  const users = db.collection('user');
  return {
    async emailOf(userId: string): Promise<string | null> {
      if (!ObjectId.isValid(userId)) return null;
      const u = await users.findOne({ _id: new ObjectId(userId) }, { projection: { email: 1 } });
      return typeof u?.email === 'string' ? u.email : null;
    },

    async findUserByEmail(email: string) {
      const u = await users.findOne(
        { email: email.trim().toLowerCase() },
        { projection: { _id: 1, emailVerified: 1, twoFactorEnabled: 1 } },
      );
      if (!u) return null;
      return {
        userId: u._id.toString(),
        emailVerified: u.emailVerified === true,
        mfaEnabled: u.twoFactorEnabled === true,
      };
    },

    /**
     * Removes the secret and backup codes, signs out all sessions, voids password-reset links,
     * and records that enrolment is required. A retry for the same recovery after it finished
     * changes nothing, so an enrolment made after the reset is never undone.
     */
    async resetMfaForRecovery(userId: string, recoveryId: string): Promise<void> {
      if (!ObjectId.isValid(userId)) throw new Error('invalid user');
      const marker = await db.collection<ReenrolDoc>(REENROL).findOne({ _id: userId });
      if (marker?.recoveryId === recoveryId) return;
      const _id = new ObjectId(userId);
      await db.collection('twoFactor').deleteMany({ userId: _id });
      await users.updateOne({ _id }, { $set: { twoFactorEnabled: false } });
      await db.collection('session').deleteMany({ userId: _id });
      await db.collection('session_state').deleteMany({ userId });
      await db.collection('reauth_totp_steps').deleteOne({ _id });
      await db
        .collection('verification')
        .deleteMany({ identifier: { $regex: '^reset-password:' }, value: userId });
      await db
        .collection<ReenrolDoc>(REENROL)
        .updateOne(
          { _id: userId },
          { $set: { recoveryId, resetAt: now() }, $unset: { reenrolledAt: '' } },
          { upsert: true },
        );
    },
  };
}

export type IdentityAdminStore = ReturnType<typeof createIdentityAdmin>;

/** True while a recovered account has not set up two-factor authentication again. */
export async function mfaReenrolmentRequired(db: Db, userId: string): Promise<boolean> {
  const m = await db
    .collection<ReenrolDoc>(REENROL)
    .findOne({ _id: userId }, { projection: { reenrolledAt: 1 } });
  return !!m && !m.reenrolledAt;
}

/** Called once the user has enabled two-factor authentication again. */
export async function markMfaReenrolled(db: Db, userId: string, at: Date = new Date()) {
  await db
    .collection<ReenrolDoc>(REENROL)
    .updateOne({ _id: userId, reenrolledAt: { $exists: false } }, { $set: { reenrolledAt: at } });
}

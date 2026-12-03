import { symmetricDecrypt } from 'better-auth/crypto';
import { ObjectId, type Db } from 'mongodb';
import { verifyPassword } from './password';
import { verifyTotp } from './totp';

/**
 * Re-authentication for sensitive actions (AUTH-010): password, plus a current TOTP code
 * when the user has two-factor authentication enabled. Returns false on any mismatch
 * without revealing which factor failed.
 */
export async function verifyReauthentication(args: {
  db: Db;
  authSecret: string;
  userId: string;
  password: string;
  totpCode?: string;
  now?: number;
}): Promise<boolean> {
  if (!ObjectId.isValid(args.userId)) return false;
  const userId = new ObjectId(args.userId);
  const account = await args.db.collection('account').findOne({ userId, providerId: 'credential' });
  const hash = typeof account?.password === 'string' ? account.password : '';
  const passwordOk = await verifyPassword({ hash, password: args.password });

  const user = await args.db.collection('user').findOne({ _id: userId });
  if (!user?.twoFactorEnabled) return passwordOk;

  const record = await args.db.collection('twoFactor').findOne({ userId });
  if (!record || typeof record.secret !== 'string' || !args.totpCode) return false;
  const secret = await symmetricDecrypt({ key: args.authSecret, data: record.secret });
  const totpOk = verifyTotp(Buffer.from(secret, 'utf8'), args.totpCode, args.now);
  return passwordOk && totpOk;
}

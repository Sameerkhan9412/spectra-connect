/**
 * Grants or revokes platform admin rights (ADMIN-001). Command line only: there is no UI path
 * to become an admin. The person must already have an account; they must also turn on
 * two-factor authentication before the admin area opens.
 *
 *   pnpm --filter @spectra/worker admin:grant -- someone@example.com --reason "Support lead"
 *   pnpm --filter @spectra/worker admin:grant -- someone@example.com --revoke --reason "Left"
 *
 * `--billing-contact` marks the person to receive refund escalations (R52); granting again without
 * it removes the mark.
 *
 * The account's email must be verified. Revoking also ends the person's open support grants.
 *
 * Uses MONGODB_URI from the environment (git-ignored .env.local). Prints no secrets.
 */
import { registerAdminModels } from '@spectra/core';
import { createDbConnection, trusted } from '@spectra/database';
import { loadLocalEnv } from '../../../../scripts/load-local-env.mjs';

async function main(): Promise<void> {
  loadLocalEnv();
  const args = process.argv.slice(2).filter((a) => a !== '--');
  const email = args.find((a) => a.includes('@'))?.toLowerCase();
  const revoke = args.includes('--revoke');
  const billingContact = args.includes('--billing-contact');
  const ri = args.indexOf('--reason');
  const reason = ri >= 0 ? (args[ri + 1] ?? '').trim() : '';
  if (!email || reason.length < 5) {
    process.stdout.write(
      'Usage: admin:grant -- <email> --reason "<why, 5+ characters>" [--revoke] [--billing-contact]\n',
    );
    process.exitCode = 2;
    return;
  }
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    process.stdout.write('NOT EXECUTED: MONGODB_URI is not set\n');
    process.exitCode = 2;
    return;
  }
  const conn = await createDbConnection(uri, { autoIndex: true, appName: 'spectra-admin-grant' });
  try {
    const user = await conn
      .db!.collection('user')
      .findOne({ email }, { projection: { _id: 1, emailVerified: 1 } });
    if (!user) {
      process.stdout.write('No account with that email. The person must sign up first.\n');
      process.exitCode = 1;
      return;
    }
    if (!revoke && user.emailVerified !== true) {
      process.stdout.write('The account email is not verified yet.\n');
      process.exitCode = 1;
      return;
    }
    const admin = registerAdminModels(conn);
    await admin.PlatformAdmin.syncIndexes();
    const actor = `cli:${process.env.USERNAME ?? process.env.USER ?? 'operator'}`;
    const userId = user._id.toString();
    let changed = true;
    if (revoke) {
      const r = await admin.PlatformAdmin.updateOne(
        { userId, status: 'active' },
        { $set: { status: 'revoked', revokedAt: new Date() } },
      );
      changed = r.modifiedCount === 1;
      if (changed) {
        await admin.BreakGlassGrant.updateMany(
          // 6d: operator filters must be trusted() (the connection sanitizes filters).
          { adminUserId: userId, revokedAt: trusted({ $exists: false }) },
          { $set: { revokedAt: new Date() } },
        );
      }
      process.stdout.write(
        changed
          ? 'Platform admin rights revoked.\n'
          : 'That person is not an active platform admin.\n',
      );
    } else {
      await admin.PlatformAdmin.updateOne(
        { userId },
        {
          $set: {
            email,
            status: 'active',
            billingContact,
            grantedBy: actor,
            grantedAt: new Date(),
          },
          $unset: { revokedAt: 1 },
        },
        { upsert: true },
      );
      process.stdout.write(
        'Platform admin rights granted. Two-factor authentication is required.\n',
      );
    }
    if (changed) {
      await conn.db!.collection('platform_audit_logs').insertOne({
        actor: { type: 'system', id: actor },
        action: revoke ? 'admin.revoked' : 'admin.granted',
        target: { kind: 'user', id: userId },
        reason,
        correlationId: `cli:${Date.now()}`,
        at: new Date(),
      });
    }
  } finally {
    await conn.close();
  }
}

void main();

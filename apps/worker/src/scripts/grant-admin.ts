/**
 * Grants or revokes platform admin rights (ADMIN-001). Command line only: there is no UI path
 * to become an admin. The person must already have an account; they must also turn on
 * two-factor authentication before the admin area opens.
 *
 *   pnpm --filter @spectra/worker admin:grant -- someone@example.com
 *   pnpm --filter @spectra/worker admin:grant -- someone@example.com --revoke
 *
 * Uses MONGODB_URI from the environment (git-ignored .env.local). Prints no secrets.
 */
import { grantPlatformAdmin, registerAdminModels } from '@spectra/core';
import { createDbConnection } from '@spectra/database';
import { loadLocalEnv } from '../../../../scripts/load-local-env.mjs';

async function main(): Promise<void> {
  loadLocalEnv();
  const args = process.argv.slice(2).filter((a) => a !== '--');
  const email = args.find((a) => a.includes('@'))?.toLowerCase();
  const revoke = args.includes('--revoke');
  if (!email) {
    process.stdout.write('Usage: admin:grant -- <email> [--revoke]\n');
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
    const user = await conn.db!.collection('user').findOne({ email }, { projection: { _id: 1 } });
    if (!user) {
      process.stdout.write('No account with that email. The person must sign up first.\n');
      process.exitCode = 1;
      return;
    }
    const admin = registerAdminModels(conn);
    await admin.PlatformAdmin.syncIndexes();
    const actor = `cli:${process.env.USERNAME ?? process.env.USER ?? 'operator'}`;
    if (revoke) {
      await admin.PlatformAdmin.updateOne(
        { userId: user._id.toString() },
        { $set: { status: 'revoked', revokedAt: new Date() } },
      );
      process.stdout.write('Platform admin rights revoked.\n');
    } else {
      await grantPlatformAdmin(
        { admin, now: () => new Date() },
        { userId: user._id.toString(), email, grantedBy: actor },
      );
      process.stdout.write(
        'Platform admin rights granted. Two-factor authentication is required.\n',
      );
    }
    await conn.db!.collection('platform_audit_logs').insertOne({
      actor: { type: 'system', id: actor },
      action: revoke ? 'admin.revoked' : 'admin.granted',
      target: { kind: 'user', id: user._id.toString() },
      correlationId: `cli:${Date.now()}`,
      at: new Date(),
    });
  } finally {
    await conn.close();
  }
}

void main();

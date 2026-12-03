/**
 * Phase 4 smoke test against the developer's Atlas Free cluster (PROVIDER_FACTS D4):
 * proves connection, TLS and a multi-document transaction work. Uses a throwaway
 * collection and synthetic data, then drops it. Run: pnpm --filter @spectra/database smoke:atlas
 * Requires MONGODB_URI in the environment (from the git-ignored .env.local). Prints no secrets.
 */
import { Schema } from 'mongoose';
import { createDbConnection } from '../connection';
import { withTxn } from '../transactions';

async function main(): Promise<void> {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    process.stdout.write('NOT EXECUTED: MONGODB_URI is not set\n');
    process.exitCode = 2;
    return;
  }
  const conn = await createDbConnection(uri, { autoIndex: true, appName: 'spectra-smoke' });
  const name = `smoke_${Date.now()}`;
  try {
    const Smoke = conn.model(name, new Schema({ n: Number }), name);
    await Smoke.createCollection();
    await withTxn(conn, async (session) => {
      await Smoke.create([{ n: 1 }, { n: 2 }], { session, ordered: true });
    });
    const committed = await Smoke.countDocuments();
    await withTxn(conn, async (session) => {
      await Smoke.create([{ n: 3 }], { session });
      throw new Error('intentional rollback');
    }).catch(() => undefined);
    const afterRollback = await Smoke.countDocuments();
    const ok = committed === 2 && afterRollback === 2;
    process.stdout.write(
      `${ok ? 'PASS' : 'FAIL'}: transaction commit=${committed} (expected 2), after rollback=${afterRollback} (expected 2)\n`,
    );
    process.exitCode = ok ? 0 : 1;
  } finally {
    await conn.dropCollection(name).catch(() => undefined);
    await conn.close();
  }
}

main().catch((err: unknown) => {
  process.stdout.write(`FAIL: ${err instanceof Error ? err.name : 'error'}\n`);
  process.exitCode = 1;
});

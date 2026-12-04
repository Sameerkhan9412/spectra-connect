/**
 * Measures round-trip time to the test database (6c resource report). Prints no secrets.
 * Read-only (ping only): it never writes or drops anything.
 *   pnpm --filter @spectra/database latency
 */
import { loadCheckEnv } from '../../../../scripts/load-local-env.mjs';
import { createDbConnection } from '../connection';
import { checkMongoTarget, withDatabase } from '../target-guard';

async function main(): Promise<void> {
  loadCheckEnv('test');
  const raw = process.env.MONGODB_TEST_URI;
  if (!raw) {
    process.stdout.write('NOT EXECUTED: MONGODB_TEST_URI is not set (.env.integration.local)\n');
    process.exitCode = 2;
    return;
  }
  const uri = withDatabase(raw, 'spectra_test'); // D-075: tests use their own database
  const t = checkMongoTarget(uri, 'test');
  const conn = await createDbConnection(uri, { appName: 'spectra-latency' });
  try {
    const db = conn.db;
    if (!db) throw new Error('no database handle');
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      const s = performance.now();
      await db.command({ ping: 1 });
      times.push(performance.now() - s);
    }
    times.sort((a, b) => a - b);
    const at = (q: number) => (times[Math.floor(q * (times.length - 1))] ?? 0).toFixed(0);
    process.stdout.write(
      `host=${t.host} database=${t.dbName} ping ms over ${times.length}: min=${at(0)} median=${at(0.5)} p90=${at(0.9)} max=${at(1)}\n`,
    );
  } finally {
    await conn.close();
  }
}

main().catch((err: unknown) => {
  process.stdout.write(`FAIL: ${err instanceof Error ? err.name : 'error'}\n`);
  process.exitCode = 1;
});

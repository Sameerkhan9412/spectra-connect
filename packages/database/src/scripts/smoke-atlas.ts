/**
 * MongoDB infrastructure check (6c; extends the Phase 4 smoke test, PROVIDER_FACTS D4).
 *
 *   pnpm --filter @spectra/database smoke:atlas               (dev:  MONGODB_URI from .env.local)
 *   pnpm --filter @spectra/database smoke:atlas -- --target=test (test: MONGODB_TEST_URI from .env.integration.local)
 *
 * Checks TLS, replica set, transactions (commit and rollback), unique indexes, server-side
 * validation, least privilege (a write to another database must be refused) and current usage.
 * Synthetic data only, in throwaway collections it drops afterwards. Prints no secrets: only the
 * host, database name, role names and counts.
 */
import { Schema } from 'mongoose';
import { loadCheckEnv } from '../../../../scripts/load-local-env.mjs';
import { createDbConnection } from '../connection';
import { checkMongoTarget, redactUris, withDatabase, type CheckTarget } from '../target-guard';
import { withTxn } from '../transactions';

type Outcome = boolean | null | 'warn';
const results: { name: string; ok: Outcome; detail: string }[] = [];
function record(name: string, ok: Outcome, detail: string): void {
  results.push({ name, ok, detail });
  const tag = ok === 'warn' ? 'WARN' : ok === null ? 'INFO' : ok ? 'PASS' : 'FAIL';
  process.stdout.write(`${tag}  ${name}: ${detail}\n`);
}

function codeOf(err: unknown): number | undefined {
  const c = (err as { code?: unknown }).code;
  return typeof c === 'number' ? c : undefined;
}

async function main(): Promise<void> {
  const target: CheckTarget = process.argv.includes('--target=test') ? 'test' : 'dev';
  const varName = target === 'dev' ? 'MONGODB_URI' : 'MONGODB_TEST_URI';
  const file = loadCheckEnv(target);
  let uri = process.env[varName];
  if (!uri) {
    process.stdout.write(
      `NOT EXECUTED: ${varName} is not set (${file ? 'not in' : 'no'} ${target === 'dev' ? '.env.local' : '.env.integration.local'})\n`,
    );
    process.exitCode = 2;
    return;
  }
  if (target === 'test' && !/\/spectra_test[a-z0-9_]{0,20}(\?|$)/.test(uri)) {
    // D-075: the owner's connection string is reused, but tests always get their own database.
    uri = withDatabase(uri, 'spectra_test');
    process.stdout.write('INFO  test database: using spectra_test on the same cluster (D-075)\n');
  }
  const t = checkMongoTarget(uri, target);
  process.stdout.write(`target=${target} host=${t.host} database=${t.dbName}\n`);

  const conn = await createDbConnection(uri, {
    autoIndex: false,
    appName: 'spectra-check',
    serverSelectionTimeoutMS: 15_000,
  });
  const stamp = `${Date.now()}`;
  const made: string[] = [];
  try {
    const db = conn.db;
    if (!db) throw new Error('no database handle');
    const admin = db.admin();

    // 1. Server, TLS and replica set
    const hello = (await db.command({ hello: 1 })) as { setName?: string; msg?: string };
    const build = (await db.command({ buildInfo: 1 })) as { version?: string };
    record(
      'replica set',
      Boolean(hello.setName),
      `setName=${hello.setName ? 'present' : 'MISSING'} version=${build.version ?? '?'}`,
    );
    record(
      'tls',
      t.local ? null : true,
      t.local ? 'local server (TLS not required)' : 'required by the URI rules and the driver',
    );

    // 2. Roles of the connected user (names only)
    const status = (await db.command({ connectionStatus: 1 })) as {
      authInfo?: { authenticatedUserRoles?: { role: string; db: string }[] };
    };
    const roles = status.authInfo?.authenticatedUserRoles ?? [];
    const roleText = roles.map((r) => `${r.role}@${r.db}`).join(', ') || 'none reported';
    const broad = roles.filter(
      (r) =>
        /AnyDatabase$|^atlasAdmin$|^root$|^dbAdmin$|^userAdmin/.test(r.role) || r.db !== t.dbName,
    );
    // D-075: the owner accepted a shared user that may have broad rights; reported, not failed.
    record(
      'least privilege (roles)',
      broad.length === 0 ? true : 'warn',
      `${roleText}${broad.length ? ' (broader than one database; accepted risk D-075)' : ''}`,
    );

    // 3. A write to another database must be refused (Unauthorized, code 13).
    // 6c-S04: skipped when the roles already show cross-database rights (nothing to learn, and
    // nothing written elsewhere). Otherwise the probe uses a unique, newly created collection in
    // a unique database name and removes only that collection.
    if (roles.some((r) => /AnyDatabase$|^atlasAdmin$|^root$/.test(r.role))) {
      record(
        'least privilege (other database)',
        'warn',
        'not probed: the roles already allow other databases (accepted risk D-075)',
      );
    } else {
      const probeDb = `spectra_privcheck_${stamp}`;
      const probe = `probe_${stamp}`;
      const other = conn.useDb(probeDb, { useCache: false }).db;
      try {
        const existing = await other?.listCollections({ name: probe }).toArray();
        if (existing?.length) throw new Error('probe collection unexpectedly exists');
        await other?.collection(probe).insertOne({ synthetic: true });
        await other?.dropCollection(probe).catch(() => undefined);
        record(
          'least privilege (other database)',
          'warn',
          'write to another database was allowed (probe removed; accepted risk D-075)',
        );
      } catch (err) {
        record(
          'least privilege (other database)',
          codeOf(err) === 13,
          codeOf(err) === 13
            ? 'refused (Unauthorized)'
            : `unexpected error code ${codeOf(err) ?? '?'}`,
        );
      }
    }

    // 4. Transactions: commit and rollback
    const txName = `check_tx_${stamp}`;
    made.push(txName);
    const Tx = conn.model(txName, new Schema({ n: Number }), txName);
    await Tx.createCollection();
    await withTxn(conn, async (session) => {
      await Tx.create([{ n: 1 }, { n: 2 }], { session, ordered: true });
    });
    const committed = await Tx.countDocuments();
    await withTxn(conn, async (session) => {
      await Tx.create([{ n: 3 }], { session });
      throw new Error('intentional rollback');
    }).catch(() => undefined);
    const after = await Tx.countDocuments();
    record(
      'transactions',
      committed === 2 && after === 2,
      `commit=${committed}/2 afterRollback=${after}/2`,
    );

    // 5. Unique index
    const uqName = `check_unique_${stamp}`;
    made.push(uqName);
    const uq = db.collection(uqName);
    await uq.createIndex({ key: 1 }, { unique: true });
    await uq.insertOne({ key: 'a' });
    try {
      await uq.insertOne({ key: 'a' });
      record('unique index', false, 'duplicate was ACCEPTED');
    } catch (err) {
      record(
        'unique index',
        codeOf(err) === 11000,
        `duplicate refused (code ${codeOf(err) ?? '?'})`,
      );
    }

    // 6. Server-side collection validation
    const valName = `check_validation_${stamp}`;
    made.push(valName);
    await db.createCollection(valName, {
      validator: {
        $jsonSchema: {
          bsonType: 'object',
          required: ['n'],
          properties: { n: { bsonType: 'int' } },
        },
      },
      validationAction: 'error',
    });
    try {
      await db.collection(valName).insertOne({ n: 'not a number' });
      record('collection validation', false, 'invalid document was ACCEPTED');
    } catch (err) {
      record(
        'collection validation',
        codeOf(err) === 121,
        `invalid document refused (code ${codeOf(err) ?? '?'})`,
      );
    }

    // 7. Usage (free-tier monitoring)
    const stats = (await db.command({ dbStats: 1, scale: 1024 })) as {
      dataSize?: number;
      storageSize?: number;
      indexSize?: number;
      collections?: number;
    };
    record(
      'usage (this database)',
      null,
      `collections=${stats.collections ?? '?'} data=${stats.dataSize ?? '?'}KB storage=${stats.storageSize ?? '?'}KB indexes=${stats.indexSize ?? '?'}KB`,
    );
    try {
      const ss = (await admin.command({ serverStatus: 1 })) as {
        connections?: { current?: number };
      };
      record(
        'usage (connections)',
        null,
        `current=${ss.connections?.current ?? '?'} (free-tier limit 500)`,
      );
    } catch {
      record('usage (connections)', null, 'not visible to this user');
    }
  } finally {
    for (const name of made) await conn.dropCollection(name).catch(() => undefined);
    await conn.close();
  }
  const failed = results.filter((r) => r.ok === false).length;
  process.stdout.write(failed ? `RESULT: FAIL (${failed} check(s))\n` : 'RESULT: PASS\n');
  process.exitCode = failed ? 1 : 0;
}

main().catch((err: unknown) => {
  const name = err instanceof Error ? err.name : 'error';
  const msg = err instanceof Error ? redactUris(err.message).slice(0, 300) : '';
  process.stdout.write(
    `FAIL: ${name}${codeOf(err) !== undefined ? ` (code ${codeOf(err)})` : ''}: ${msg}\n`,
  );
  process.exitCode = 1;
});

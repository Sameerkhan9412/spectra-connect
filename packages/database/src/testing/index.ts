import type { Connection } from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { loadCheckEnv } from '../../../../scripts/load-local-env.mjs';
import { createDbConnection } from '../connection';
import { checkMongoTarget, withDatabase } from '../target-guard';

export interface TestDb {
  uri: string;
  stop: () => Promise<void>;
  /** `memory` (local in-memory replica set) or `atlas` (the real cluster, 6c). */
  kind: 'memory' | 'atlas';
  /**
   * Memory mode only: takes the database down and brings it back on the same address, to test
   * outage recovery (6c). Not available against Atlas (we never disrupt the real cluster).
   */
  outage?: (downMs: number) => Promise<void>;
}

/** True when the suites run against the real Atlas cluster (`SPECTRA_TEST_DB=atlas`, 6c). */
export const usingAtlas = (): boolean => process.env.SPECTRA_TEST_DB === 'atlas';

/**
 * Starts the test database. By default an in-memory single-node MongoDB **replica set**, so tests
 * exercise real multi-document transactions (ADR-003); the binary is cached under
 * node_modules/.cache. With `SPECTRA_TEST_DB=atlas` (6c) the suites run against the real Atlas
 * cluster instead, always in a `spectra_test*` database (D-075), never the development one.
 */
export async function startTestReplSet(): Promise<TestDb> {
  if (usingAtlas()) return startAtlasTestDb();
  const replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await replSet.waitUntilRunning();
  return {
    uri: replSet.getUri(),
    kind: 'memory',
    stop: async () => {
      await replSet.stop();
    },
    outage: async (downMs: number) => {
      await replSet.stop({ doCleanup: false, force: false });
      await new Promise((r) => setTimeout(r, downMs));
      await replSet.start();
      await replSet.waitUntilRunning();
    },
  };
}

/**
 * Atlas mode: reads MONGODB_TEST_URI from `.env.integration.local`, confines it to the
 * `spectra_test` database, and empties that database's collections (dropCollection only; never
 * dropDatabase, never another database) so each test file starts clean.
 */
async function startAtlasTestDb(): Promise<TestDb> {
  // 6c-S05: only the sequential runner may use Atlas; packages run in parallel (turbo) would
  // empty each other's collections in the shared test database.
  if (process.env.SPECTRA_ATLAS_RUNNER !== '1') {
    throw new Error('Atlas test mode runs only through `pnpm test:atlas` (one package at a time)');
  }
  loadCheckEnv('test');
  const raw = process.env.MONGODB_TEST_URI;
  if (!raw)
    throw new Error('SPECTRA_TEST_DB=atlas needs MONGODB_TEST_URI in .env.integration.local');
  const uri = /\/spectra_test[a-z0-9_]{0,20}(\?|$)/.test(raw)
    ? raw
    : withDatabase(raw, 'spectra_test');
  const target = checkMongoTarget(uri, 'test'); // throws for anything but a spectra_test* database
  const conn = await createDbConnection(uri, {
    appName: 'spectra-it',
    serverSelectionTimeoutMS: 20_000,
  });
  try {
    const db = conn.db;
    if (!db || db.databaseName !== target.dbName) throw new Error('unexpected test database');
    const names = (await db.listCollections({}, { nameOnly: true }).toArray())
      .map((c) => c.name)
      .filter((n) => !n.startsWith('system.'));
    await Promise.all(names.map((n) => db.dropCollection(n).catch(() => undefined)));
  } finally {
    await conn.close();
  }
  return { uri, kind: 'atlas', stop: () => Promise.resolve() };
}

/**
 * Empties every collection of a connection, in parallel (one network round trip on Atlas
 * instead of one per collection). Test-only.
 */
export async function clearCollections(conn: Connection): Promise<void> {
  await Promise.all(Object.values(conn.collections).map((c) => c.deleteMany({})));
}

/**
 * Database name for suites that pick their own (auth). In Atlas mode every suite uses
 * `spectra_test`, which the harness empties at the start of each file (D-075).
 */
export function testDbName(localName: string): string {
  return usingAtlas() ? 'spectra_test' : localName;
}

/** A per-test time limit that stretches in Atlas mode (real network round trips, 6c). */
export function testTimeout(ms: number): number {
  return usingAtlas() ? Math.max(ms, 900_000) : ms;
}

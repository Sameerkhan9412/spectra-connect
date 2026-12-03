/**
 * Local development / E2E MongoDB: a single-node replica set (transactions work) using the
 * project-local MongoDB test binary. No system install, no Docker, no cloud account.
 *   pnpm --filter @spectra/database dev:mongo            → persistent data in .dev-data/mongo
 *   pnpm --filter @spectra/database dev:mongo -- --memory → in-memory (used by E2E tests)
 * Options: --port <n> (default 27077). Prints the connection string for MONGODB_URI.
 * For development only; never use for real or personal data (PRIV-008).
 */
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

const args = process.argv.slice(2);
const portArg = args[args.indexOf('--port') + 1];
const port = args.includes('--port') && portArg ? Number(portArg) : 27077;
const inMemory = args.includes('--memory');

process.env.MONGOMS_DOWNLOAD_DIR ??= fileURLToPath(
  new URL('../../../../node_modules/.cache/mongodb-memory-server', import.meta.url),
);

async function main(): Promise<void> {
  const dbPath = inMemory
    ? undefined
    : fileURLToPath(new URL('../../../../.dev-data/mongo', import.meta.url));
  if (dbPath) mkdirSync(dbPath, { recursive: true });
  const rs = await MongoMemoryReplSet.create({
    replSet: { name: 'rs0', count: 1, storageEngine: 'wiredTiger' },
    instanceOpts: [{ port, ...(dbPath ? { dbPath } : {}), storageEngine: 'wiredTiger' }],
  });
  await rs.waitUntilRunning();
  process.stdout.write(
    `MongoDB dev replica set ready (${inMemory ? 'in-memory' : 'persistent: .dev-data/mongo'})\n` +
      `MONGODB_URI=mongodb://127.0.0.1:${port}/spectra_dev?replicaSet=rs0\n`,
  );
  const shutdown = () => {
    void rs.stop({ doCleanup: inMemory }).then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err: unknown) => {
  process.stderr.write(`dev-mongo failed: ${err instanceof Error ? err.message : 'error'}\n`);
  process.exit(1);
});

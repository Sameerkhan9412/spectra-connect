import { MongoMemoryReplSet } from 'mongodb-memory-server';

/**
 * Starts an in-memory single-node MongoDB **replica set** so tests exercise real
 * multi-document transactions (ADR-003). The binary is cached under node_modules/.cache.
 */
export async function startTestReplSet(): Promise<{ uri: string; stop: () => Promise<void> }> {
  const replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await replSet.waitUntilRunning();
  return {
    uri: replSet.getUri(),
    stop: async () => {
      await replSet.stop();
    },
  };
}

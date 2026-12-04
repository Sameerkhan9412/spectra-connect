import mongoose, { type Connection } from 'mongoose';
import { assertSafeMongoUri } from './target-guard';

export interface DbConnectionOptions {
  /** Create indexes automatically. Off in production; indexes come from migrations (ADR-003). */
  autoIndex?: boolean;
  appName?: string;
  serverSelectionTimeoutMS?: number;
  /** Connections per process (6c). Atlas M0 allows 500 in total across all processes. */
  maxPoolSize?: number;
  /** How long an operation waits for a free pooled connection before failing. */
  waitQueueTimeoutMS?: number;
  /** A socket with no reply for this long is closed (the operation fails, then is retried by callers). */
  socketTimeoutMS?: number;
}

/**
 * Pool and timeout defaults (6c, D-071). Bounded so several web and worker processes stay well
 * under the free cluster's 500 connections, and every wait has an upper limit:
 * - server selection 10 s (cluster unreachable, e.g. IP not allowed or an outage);
 * - connect 10 s; socket 45 s; waiting for a pooled connection 10 s;
 * - idle connections closed after 60 s.
 * The driver reconnects automatically after an outage; `retryWrites`/`retryReads` retry one
 * transient failure; multi-document transactions are retried by `withTxn`.
 */
export const DB_POOL_DEFAULTS = {
  maxPoolSize: 10,
  minPoolSize: 0,
  maxIdleTimeMS: 60_000,
  connectTimeoutMS: 10_000,
  socketTimeoutMS: 45_000,
  waitQueueTimeoutMS: 10_000,
  serverSelectionTimeoutMS: 10_000,
} as const;

/**
 * Opens a dedicated Mongoose connection. Callers own its lifecycle (close on shutdown).
 * Strict query filters are enabled so unknown fields in filters are rejected, not ignored.
 */
export async function createDbConnection(
  uri: string,
  opts: DbConnectionOptions = {},
): Promise<Connection> {
  // 6c-S02: every connection (web, worker, scripts, tests) refuses switched-off certificate
  // checks, repeated options and non-TLS cloud servers before anything is sent.
  assertSafeMongoUri(uri);
  const conn = mongoose.createConnection(uri, {
    autoIndex: opts.autoIndex ?? false,
    appName: opts.appName ?? 'spectra',
    serverSelectionTimeoutMS:
      opts.serverSelectionTimeoutMS ?? DB_POOL_DEFAULTS.serverSelectionTimeoutMS,
    maxPoolSize: opts.maxPoolSize ?? DB_POOL_DEFAULTS.maxPoolSize,
    minPoolSize: DB_POOL_DEFAULTS.minPoolSize,
    maxIdleTimeMS: DB_POOL_DEFAULTS.maxIdleTimeMS,
    connectTimeoutMS: DB_POOL_DEFAULTS.connectTimeoutMS,
    socketTimeoutMS: opts.socketTimeoutMS ?? DB_POOL_DEFAULTS.socketTimeoutMS,
    waitQueueTimeoutMS: opts.waitQueueTimeoutMS ?? DB_POOL_DEFAULTS.waitQueueTimeoutMS,
    retryWrites: true,
    retryReads: true,
  });
  conn.set('strictQuery', 'throw');
  conn.set('sanitizeFilter', true);
  return conn.asPromise();
}

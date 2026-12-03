import mongoose, { type Connection } from 'mongoose';

export interface DbConnectionOptions {
  /** Create indexes automatically. Off in production; indexes come from migrations (ADR-003). */
  autoIndex?: boolean;
  appName?: string;
  serverSelectionTimeoutMS?: number;
}

/**
 * Opens a dedicated Mongoose connection. Callers own its lifecycle (close on shutdown).
 * Strict query filters are enabled so unknown fields in filters are rejected, not ignored.
 */
export async function createDbConnection(
  uri: string,
  opts: DbConnectionOptions = {},
): Promise<Connection> {
  const conn = mongoose.createConnection(uri, {
    autoIndex: opts.autoIndex ?? false,
    appName: opts.appName ?? 'spectra',
    serverSelectionTimeoutMS: opts.serverSelectionTimeoutMS ?? 10_000,
    retryWrites: true,
  });
  conn.set('strictQuery', 'throw');
  conn.set('sanitizeFilter', true);
  return conn.asPromise();
}

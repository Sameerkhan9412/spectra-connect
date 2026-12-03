import mongoose from 'mongoose';

/**
 * Connections run with `sanitizeFilter` (THREAT_MODEL T27): query operators coming from
 * untrusted objects are neutralised. Repository code that builds operator filters itself
 * (e.g. the conditional wallet update `{ availablePaise: trusted({ $gte: amount }) }`)
 * marks them explicitly. Never pass request data to `trusted`.
 */
export function trusted<T extends Record<string, unknown>>(filter: T): T {
  return mongoose.trusted<T>(filter);
}

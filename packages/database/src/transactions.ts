import type { ClientSession, Connection } from 'mongoose';
import { hasErrorLabel } from './errors';

export interface TxnOptions {
  /** Maximum attempts for transient errors (LLD §5). Default 5. */
  maxAttempts?: number;
  /** Base backoff in ms; full jitter is applied. Default 20 ms. */
  baseBackoffMs?: number;
  /** Upper bound for a single backoff in ms. Default 500 ms. */
  maxBackoffMs?: number;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const jitter = (base: number, cap: number, attempt: number) =>
  Math.random() * Math.min(cap, base * 2 ** attempt);

/**
 * Runs `fn` in a MongoDB multi-document transaction (snapshot reads, majority writes)
 * with **bounded** retries on TransientTransactionError and UnknownTransactionCommitResult.
 * Never put external calls (providers, HTTP) inside `fn`.
 */
export async function withTxn<T>(
  conn: Connection,
  fn: (session: ClientSession) => Promise<T>,
  opts: TxnOptions = {},
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 5;
  const base = opts.baseBackoffMs ?? 20;
  const cap = opts.maxBackoffMs ?? 500;
  const session = await conn.startSession();
  try {
    for (let attempt = 1; ; attempt++) {
      session.startTransaction({
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
      });
      let result: T;
      try {
        result = await fn(session);
      } catch (err) {
        if (session.inTransaction()) await session.abortTransaction();
        if (hasErrorLabel(err, 'TransientTransactionError') && attempt < maxAttempts) {
          await sleep(jitter(base, cap, attempt));
          continue;
        }
        throw err;
      }
      // Commit, retrying only the commit on UnknownTransactionCommitResult.
      for (let commitAttempt = 1; ; commitAttempt++) {
        try {
          await session.commitTransaction();
          return result;
        } catch (err) {
          if (hasErrorLabel(err, 'UnknownTransactionCommitResult') && commitAttempt < maxAttempts) {
            await sleep(jitter(base, cap, commitAttempt));
            continue;
          }
          if (hasErrorLabel(err, 'TransientTransactionError') && attempt < maxAttempts) {
            break; // retry the whole transaction
          }
          throw err;
        }
      }
      await sleep(jitter(base, cap, attempt));
    }
  } finally {
    await session.endSession();
  }
}

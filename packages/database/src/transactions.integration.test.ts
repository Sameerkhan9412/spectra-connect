import { Schema, type Connection } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDbConnection } from './connection';
import { isDuplicateKeyError } from './errors';
import { startTestReplSet } from './testing';
import { withTxn } from './transactions';
import { trusted } from './trusted';

// Synthetic test-only schemas (not the production data model).
interface Account {
  key: string;
  availablePaise: number;
}
interface Entry {
  accountKey: string;
  idempotencyKey: string;
  amountPaise: number;
}

let stop: () => Promise<void>;
let conn: Connection;

beforeAll(async () => {
  const rs = await startTestReplSet();
  stop = rs.stop;
  conn = await createDbConnection(rs.uri, { autoIndex: true });
  conn.model<Account>(
    'TestAccount',
    new Schema<Account>({
      key: { type: String, unique: true },
      availablePaise: { type: Number, min: 0 },
    }),
  );
  const entrySchema = new Schema<Entry>({
    accountKey: String,
    idempotencyKey: String,
    amountPaise: Number,
  });
  entrySchema.index({ accountKey: 1, idempotencyKey: 1 }, { unique: true });
  conn.model<Entry>('TestEntry', entrySchema);
  await conn.syncIndexes();
});

afterAll(async () => {
  await conn?.close();
  await stop?.();
});

beforeEach(async () => {
  await conn.model('TestAccount').deleteMany({});
  await conn.model('TestEntry').deleteMany({});
  await conn.model('TestAccount').create({ key: 'w1', availablePaise: 1_000 });
});

const Account = () => conn.model<Account>('TestAccount');
const Entry = () => conn.model<Entry>('TestEntry');

/** Atomic conditional debit + ledger entry in one transaction (the BR-001 pattern). */
async function debit(
  amount: number,
  idempotencyKey: string,
  maxAttempts = 5,
): Promise<'ok' | 'insufficient'> {
  return withTxn(
    conn,
    async (session) => {
      const res = await Account().updateOne(
        { key: 'w1', availablePaise: trusted({ $gte: amount }) },
        { $inc: { availablePaise: -amount } },
        { session },
      );
      if (res.modifiedCount !== 1) return 'insufficient';
      await Entry().create([{ accountKey: 'w1', idempotencyKey, amountPaise: -amount }], {
        session,
      });
      return 'ok';
    },
    { maxAttempts },
  );
}

describe('sanitizeFilter (THREAT_MODEL T27)', () => {
  it('neutralises query operators that arrive inside untrusted input', async () => {
    const untrusted = JSON.parse('{ "$ne": "nobody" }') as unknown as string;
    const result = await Account()
      .findOne({ key: untrusted })
      .lean()
      .catch(() => 'rejected' as const);
    // Either rejected as an invalid value or matched literally (no document) — never a bypass.
    expect(result === 'rejected' || result === null).toBe(true);
  });
});

describe('withTxn on a real replica set', () => {
  it('commits all writes together', async () => {
    expect(await debit(300, 'k1')).toBe('ok');
    expect((await Account().findOne({ key: 'w1' }).lean())?.availablePaise).toBe(700);
    expect(await Entry().countDocuments()).toBe(1);
  });

  it('rolls back every write when the function throws', async () => {
    await expect(
      withTxn(conn, async (session) => {
        await Account().updateOne({ key: 'w1' }, { $inc: { availablePaise: -100 } }, { session });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect((await Account().findOne({ key: 'w1' }).lean())?.availablePaise).toBe(1_000);
  });

  it('rejects a replayed idempotency key and rolls back its balance change', async () => {
    expect(await debit(100, 'same')).toBe('ok');
    const replay = debit(100, 'same');
    await expect(replay).rejects.toSatisfy(isDuplicateKeyError);
    expect((await Account().findOne({ key: 'w1' }).lean())?.availablePaise).toBe(900);
    expect(await Entry().countDocuments()).toBe(1);
  });

  it('never lets 50 concurrent debits overdraw the balance (BR-001 pattern)', async () => {
    // Heavy contention on one document: allow more transient-conflict retries than the default.
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => debit(30, `c${i}`, 60)));
    const ok = results.filter((r) => r === 'ok').length;
    const balance = (await Account().findOne({ key: 'w1' }).lean())?.availablePaise;
    expect(ok).toBe(33); // floor(1000 / 30)
    expect(balance).toBe(1_000 - ok * 30);
    expect(balance).toBeGreaterThanOrEqual(0);
    expect(await Entry().countDocuments()).toBe(ok);
  });
});

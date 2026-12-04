import { createDbConnection } from '@spectra/database';
import {
  clearCollections,
  startTestReplSet,
  testTimeout,
  type TestDb,
} from '@spectra/database/testing';
import type { Connection } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  enqueue,
  PermanentJobError,
  registerOutboxModel,
  runDueEvents,
  type JobHandler,
  type OutboxModel,
} from './outbox';

/**
 * 6c (D-074: no Redis): the MongoDB outbox is the job queue. These tests prove, against the real
 * database (in-memory replica set, or Atlas with `pnpm test:atlas`), the behaviours BullMQ would
 * otherwise have provided. Two connections stand in for two worker processes.
 */
let db: TestDb;
let a: Connection;
let b: Connection;
let qa: OutboxModel;
let qb: OutboxModel;
let clock = new Date('2026-12-04T10:00:00.000Z');
const now = () => clock;

beforeAll(async () => {
  db = await startTestReplSet();
  a = await createDbConnection(db.uri, { autoIndex: true, appName: 'worker-a' });
  b = await createDbConnection(db.uri, { autoIndex: true, appName: 'worker-b' });
  qa = registerOutboxModel(a);
  qb = registerOutboxModel(b);
  await a.syncIndexes();
});

afterAll(async () => {
  await a?.close();
  await b?.close();
  await db?.stop();
});

beforeEach(async () => {
  clock = new Date('2026-12-04T10:00:00.000Z');
  await clearCollections(a);
});

describe('MongoDB job queue (6c)', () => {
  it('producer and consumer: an enqueued job runs once and is marked done', async () => {
    const seen: unknown[] = [];
    await enqueue(qa, null, { type: 't', payload: { n: 1 }, dedupKey: 'p1' }, now());
    const r = await runDueEvents(qb, { t: (p) => Promise.resolve(void seen.push(p)) }, now);
    expect(r).toEqual({ ran: 1, failed: 0 });
    expect(seen).toEqual([{ n: 1 }]);
    expect((await qa.findOne({ dedupKey: 'p1' }).lean())?.status).toBe('done');
  });

  it('duplicate prevention: the same key enqueued many times, concurrently, is one job', async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        enqueue(i % 2 ? qa : qb, null, { type: 't', payload: { i }, dedupKey: 'dup' }, now()),
      ),
    );
    expect(await qa.countDocuments({ dedupKey: 'dup' })).toBe(1);
  });

  it('delayed and scheduled jobs run only when due', async () => {
    const runs: string[] = [];
    const h: JobHandler = (p) => Promise.resolve(void runs.push(String(p.k)));
    await enqueue(
      qa,
      null,
      {
        type: 't',
        payload: { k: 'later' },
        dedupKey: 'd1',
        availableAt: new Date(clock.getTime() + 60_000),
      },
      now(),
    );
    expect((await runDueEvents(qa, { t: h }, now)).ran).toBe(0);
    clock = new Date(clock.getTime() + 60_000);
    expect((await runDueEvents(qa, { t: h }, now)).ran).toBe(1);
    expect(runs).toEqual(['later']);
  });

  it('retries with exponential backoff, then dead-letters after the attempt limit', async () => {
    await enqueue(qa, null, { type: 'flaky', payload: {}, dedupKey: 'r1' }, now());
    const fail: JobHandler = () => Promise.reject(new Error('temporary'));
    const delays: number[] = [];
    for (let i = 0; i < 3; i++) {
      await runDueEvents(qa, { flaky: fail }, now, { maxAttempts: 3 });
      const ev = await qa.findOne({ dedupKey: 'r1' }).lean();
      delays.push((ev?.availableAt.getTime() ?? 0) - clock.getTime());
      if (ev) clock = new Date(ev.availableAt.getTime());
    }
    expect(delays).toEqual([2000, 4000, 8000]);
    const ev = await qa.findOne({ dedupKey: 'r1' }).lean();
    expect(ev?.status).toBe('dead');
    expect(ev?.lastError).toBe('Error: temporary');
    // A dead job is never picked up again on its own.
    clock = new Date(clock.getTime() + 3600_000);
    expect((await runDueEvents(qa, { flaky: fail }, now)).ran).toBe(0);
  });

  it('a permanent error dead-letters at once', async () => {
    await enqueue(qa, null, { type: 'bad', payload: {}, dedupKey: 'x1' }, now());
    await runDueEvents(
      qa,
      { bad: () => Promise.reject(new PermanentJobError('bad payload')) },
      now,
    );
    expect((await qa.findOne({ dedupKey: 'x1' }).lean())?.status).toBe('dead');
  });

  it('concurrent workers: every job runs exactly once across two processes', async () => {
    for (let i = 0; i < 30; i++) {
      await enqueue(qa, null, { type: 'c', payload: { i }, dedupKey: `c${i}` }, now());
    }
    const counts = new Map<number, number>();
    const h: JobHandler = async (p) => {
      const i = Number(p.i);
      counts.set(i, (counts.get(i) ?? 0) + 1);
      await new Promise((r) => setTimeout(r, 5));
    };
    const [ra, rb] = await Promise.all([
      runDueEvents(qa, { c: h }, now, { limit: 100 }),
      runDueEvents(qb, { c: h }, now, { limit: 100 }),
    ]);
    expect(ra.ran + rb.ran).toBe(30);
    expect(counts.size).toBe(30);
    expect([...counts.values()].every((n) => n === 1)).toBe(true);
    expect(await qa.countDocuments({ status: 'done' })).toBe(30);
  });

  it('worker crash: a job whose lease expired is taken over by another worker', async () => {
    await enqueue(qa, null, { type: 'k', payload: {}, dedupKey: 'crash' }, now());
    // Worker A claims the job and "crashes" (it never finishes or releases the lease).
    await qa.updateOne(
      { dedupKey: 'crash' },
      {
        $set: { status: 'dispatched', leaseUntil: new Date(clock.getTime() + 60_000) },
        $inc: { attempts: 1 },
      },
    );
    const runs: string[] = [];
    const h: JobHandler = () => Promise.resolve(void runs.push('b'));
    expect((await runDueEvents(qb, { k: h }, now)).ran).toBe(0); // lease still valid
    clock = new Date(clock.getTime() + 61_000);
    expect((await runDueEvents(qb, { k: h }, now)).ran).toBe(1);
    expect(runs).toEqual(['b']);
    const ev = await qa.findOne({ dedupKey: 'crash' }).lean();
    expect(ev?.status).toBe('done');
    expect(ev?.attempts).toBe(2);
  });

  it('application restart: pending jobs survive and a fresh connection processes them', async () => {
    await enqueue(qa, null, { type: 'r', payload: {}, dedupKey: 'restart' }, now());
    const fresh = await createDbConnection(db.uri, { appName: 'worker-restarted' });
    try {
      const q = registerOutboxModel(fresh);
      expect((await runDueEvents(q, { r: () => Promise.resolve() }, now)).ran).toBe(1);
    } finally {
      await fresh.close();
    }
  });

  it(
    'database outage: the worker survives errors while the database is down and finishes the job once',
    async (ctx) => {
      if (!db.outage) {
        ctx.skip(); // Atlas: we never take the real cluster down (reported as not executed)
        return;
      }
      let runs = 0;
      const h: JobHandler = () => Promise.resolve(void runs++);
      const tick = () =>
        runDueEvents(qa, { o: h }, now).catch((err: unknown) => {
          errors.push((err as Error).name);
          return { ran: 0, failed: 0 };
        });
      const errors: string[] = [];
      // The database goes down for 1.5 s while the worker keeps polling.
      const down = db.outage(1500);
      await new Promise((r) => setTimeout(r, 300));
      const t0 = Date.now();
      await enqueue(qa, null, { type: 'o', payload: {}, dedupKey: 'outage' }, now()).catch(
        (err: unknown) => void errors.push((err as Error).name),
      );
      // Either the driver waited for the server to return (short outage) or the call failed.
      const blockedMs = Date.now() - t0;
      await tick();
      await down;
      // After the outage: enqueue again (a no-op if the first write landed) and keep polling; a
      // claim cut off by the outage is recovered when its lease expires.
      await enqueue(qa, null, { type: 'o', payload: {}, dedupKey: 'outage' }, now());
      for (let i = 0; i < 20 && runs === 0; i++) {
        clock = new Date(clock.getTime() + 61_000);
        await tick();
        if (runs === 0) await new Promise((r) => setTimeout(r, 250));
      }
      expect(blockedMs >= 800 || errors.length > 0).toBe(true); // the outage was real
      expect(runs).toBe(1);
      expect((await qa.findOne({ dedupKey: 'outage' }).lean())?.status).toBe('done');
      expect(await qa.countDocuments({ dedupKey: 'outage' })).toBe(1);
    },
    testTimeout(120_000),
  );
});

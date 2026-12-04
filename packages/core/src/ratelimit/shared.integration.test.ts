import { createDbConnection } from '@spectra/database';
import { clearCollections, startTestReplSet } from '@spectra/database/testing';
import type { Connection } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireSlot,
  paceShared,
  registerRateLimitModels,
  releaseSlot,
  renewSlot,
  takeShared,
  type RateLimitModels,
} from './shared';

/**
 * 6c (D-074): shared limits in MongoDB. Two separate connections stand in for two web or
 * worker processes; the limits must hold across both.
 */
let stop: () => Promise<void>;
let a: Connection;
let b: Connection;
let ma: RateLimitModels;
let mb: RateLimitModels;
const T0 = new Date('2026-12-04T10:00:00.000Z');

beforeAll(async () => {
  const rs = await startTestReplSet();
  stop = rs.stop;
  a = await createDbConnection(rs.uri, { autoIndex: true, appName: 'proc-a' });
  b = await createDbConnection(rs.uri, { autoIndex: true, appName: 'proc-b' });
  ma = registerRateLimitModels(a);
  mb = registerRateLimitModels(b);
  await a.syncIndexes();
});

afterAll(async () => {
  await a?.close();
  await b?.close();
  await stop?.();
});

beforeEach(async () => {
  await clearCollections(a);
});

describe('shared fixed-window limit (6c)', () => {
  it('allows exactly the limit across two processes under concurrency', async () => {
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        takeShared(i % 2 ? ma : mb, 'heavy:user1', 10, 60_000, T0),
      ),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
    expect(Math.max(...results.map((r) => r.count))).toBe(40);
  });

  it('starts a fresh window, keeps keys apart, and sets an expiry for cleanup', async () => {
    for (let i = 0; i < 3; i++) await takeShared(ma, 'k:x', 3, 60_000, T0);
    expect((await takeShared(ma, 'k:x', 3, 60_000, T0)).allowed).toBe(false);
    expect((await takeShared(ma, 'k:y', 3, 60_000, T0)).allowed).toBe(true);
    const next = new Date(T0.getTime() + 60_000);
    expect((await takeShared(mb, 'k:x', 3, 60_000, next)).allowed).toBe(true);
    const doc = await ma.RateCounter.findOne({ _id: `k:x|${T0.getTime()}` }).lean();
    expect(doc?.expiresAt.getTime()).toBe(T0.getTime() + 120_000);
  });

  it('refuses malformed keys', async () => {
    await expect(takeShared(ma, 'bad key {$gt}', 1, 1000, T0)).rejects.toThrow(/invalid/);
  });

  it('paces a per-second budget shared by two workers', async () => {
    let clock = T0.getTime();
    const now = () => new Date(clock);
    const sleep = (ms: number) => {
      clock += ms;
      return Promise.resolve();
    };
    const sends: number[] = [];
    for (let i = 0; i < 12; i++) {
      expect(await paceShared(i % 2 ? ma : mb, 'num:abc', 5, now, sleep)).toBe(true);
      sends.push(clock);
    }
    // 5 per second: 12 sends need three one-second windows.
    const windows = new Set(sends.map((t) => Math.floor(t / 1000)));
    expect(windows.size).toBe(3);
    for (const w of windows) {
      expect(sends.filter((t) => Math.floor(t / 1000) === w).length).toBeLessThanOrEqual(5);
    }
  });
});

describe('shared stream slots (6c)', () => {
  it('never hands out more than max slots under concurrency', async () => {
    const leases = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        acquireSlot(i % 2 ? ma : mb, 'sse:user1', 3, 60_000, `h${i}`, T0),
      ),
    );
    expect(leases.filter(Boolean)).toHaveLength(3);
  });

  it('frees a slot on release, and reclaims a crashed holder after its lease expires', async () => {
    const l1 = await acquireSlot(ma, 'sse:u2', 1, 60_000, 'h1', T0);
    expect(l1).not.toBeNull();
    expect(await acquireSlot(mb, 'sse:u2', 1, 60_000, 'h2', T0)).toBeNull();
    // Process A "crashes": no release. After the lease, B can take the slot.
    const later = new Date(T0.getTime() + 61_000);
    const l2 = await acquireSlot(mb, 'sse:u2', 1, 60_000, 'h2', later);
    expect(l2?.holder).toBe('h2');
    // A's late renewal fails: it lost the slot.
    if (l1) expect(await renewSlot(ma, l1, 60_000, later)).toBe(false);
    if (l2) {
      expect(await renewSlot(mb, l2, 60_000, later)).toBe(true);
      await releaseSlot(mb, l2);
    }
    expect(await acquireSlot(ma, 'sse:u2', 1, 60_000, 'h3', later)).not.toBeNull();
  });
});

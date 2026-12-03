import { describe, expect, it } from 'vitest';
import { startLoop } from './loop';

describe('outbox loop', () => {
  it('keeps running through errors, idles when there is no work, and stops cleanly', async () => {
    let ticks = 0;
    const errors: unknown[] = [];
    const loop = startLoop(
      () => {
        ticks++;
        if (ticks === 2) return Promise.reject(new Error('db blip'));
        return Promise.resolve({ ran: ticks < 4 ? 1 : 0 });
      },
      { idleMs: 5, onError: (e) => errors.push(e) },
    );
    await new Promise((r) => setTimeout(r, 60));
    await loop.stop();
    const after = ticks;
    await new Promise((r) => setTimeout(r, 20));
    expect(ticks).toBe(after);
    expect(ticks).toBeGreaterThanOrEqual(4);
    expect(errors).toHaveLength(1);
  });
});

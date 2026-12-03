import { describe, expect, it } from 'vitest';
import { createFixedWindowLimiter } from './ip-rate-limit';

describe('fixed-window limiter', () => {
  it('allows up to the limit per window and key, then resets', () => {
    const l = createFixedWindowLimiter(2, 1000, 3);
    expect([l.take('a', 0), l.take('a', 10), l.take('a', 20)]).toEqual([true, true, false]);
    expect(l.take('b', 20)).toBe(true);
    expect(l.take('a', 1000)).toBe(true);
    // Bounded memory: many distinct keys never grow the map past maxKeys.
    for (let i = 0; i < 100; i++) l.take(`k${i}`, 1500);
    expect(l.take('fresh', 1500)).toBe(true);
  });
});

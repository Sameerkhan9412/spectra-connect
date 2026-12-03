import { describe, expect, it } from 'vitest';
import { redisConnectionFromUrl } from './redis';

describe('redisConnectionFromUrl', () => {
  it('enables TLS for rediss:// and sets BullMQ-required options', () => {
    const opts = redisConnectionFromUrl(
      'rediss://default:p%40ss@example.upstash.io:6380/0',
    ) as Record<string, unknown>;
    expect(opts).toMatchObject({
      host: 'example.upstash.io',
      port: 6380,
      username: 'default',
      password: 'p@ss',
      db: 0,
      maxRetriesPerRequest: null,
      tls: { servername: 'example.upstash.io' },
    });
  });

  it('has no TLS for redis:// (local CI service only)', () => {
    const opts = redisConnectionFromUrl('redis://localhost:6379') as Record<string, unknown>;
    expect(opts.tls).toBeUndefined();
    expect(opts.port).toBe(6379);
  });

  it('rejects other schemes', () => {
    expect(() => redisConnectionFromUrl('http://localhost:6379')).toThrow(/redis:\/\//);
  });
});

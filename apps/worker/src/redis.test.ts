import { describe, expect, it } from 'vitest';
import { checkRedisTarget, redisConnectionFromUrl } from './redis';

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

describe('checkRedisTarget (6c)', () => {
  it('accepts rediss:// with a password and reports only the host', () => {
    expect(checkRedisTarget('rediss://default:secret@x.upstash.io:6379')).toEqual({
      host: 'x.upstash.io',
      local: false,
    });
  });

  it('refuses plain redis:// for a cloud host, without echoing the URL', () => {
    let msg = '';
    try {
      checkRedisTarget('redis://default:secret@x.upstash.io:6379');
    } catch (err) {
      msg = (err as Error).message;
    }
    expect(msg).toMatch(/rediss:\/\/ \(TLS\)/);
    expect(msg).not.toContain('secret');
  });

  it('refuses a cloud URL without a password; allows localhost without TLS', () => {
    expect(() => checkRedisTarget('rediss://x.upstash.io:6379')).toThrow(/password/);
    expect(checkRedisTarget('redis://localhost:6379').local).toBe(true);
  });
});

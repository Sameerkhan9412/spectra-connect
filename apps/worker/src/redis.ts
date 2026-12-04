import type { ConnectionOptions } from 'bullmq';

/**
 * BullMQ connection options from a redis:// or rediss:// URL (ADR-006, PROVIDER_FACTS Q1):
 * - TLS when the scheme is rediss:// (required for cloud Redis, SEC-006);
 * - maxRetriesPerRequest: null, required by BullMQ workers.
 * The server must use maxmemory-policy noeviction; checked by redis-check.
 */
export function redisConnectionFromUrl(url: string): ConnectionOptions {
  const parsed = new URL(url);
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error('REDIS_URL must use redis:// or rediss://');
  }
  const db = parsed.pathname && parsed.pathname !== '/' ? Number(parsed.pathname.slice(1)) : 0;
  return {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 6379,
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    db: Number.isInteger(db) ? db : 0,
    ...(parsed.protocol === 'rediss:' ? { tls: { servername: parsed.hostname } } : {}),
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  };
}

const LOCAL_REDIS_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Safety rules for a Redis target (6c): a non-local server must use rediss:// (TLS with
 * certificate validation, which ioredis keeps on by default and we never switch off).
 * Returns the host only, safe to print. Never includes the URL in errors.
 */
export function checkRedisTarget(url: string): { host: string; local: boolean } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('REDIS URL is not a valid URL');
  }
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error('REDIS URL must use redis:// or rediss://');
  }
  const local = LOCAL_REDIS_HOSTS.has(parsed.hostname.toLowerCase());
  if (!local && parsed.protocol !== 'rediss:') {
    throw new Error(
      'a cloud Redis must use rediss:// (TLS); plain redis:// is allowed only on localhost',
    );
  }
  if (!local && !parsed.password) {
    throw new Error('a cloud Redis URL must include a password');
  }
  return { host: parsed.hostname, local };
}

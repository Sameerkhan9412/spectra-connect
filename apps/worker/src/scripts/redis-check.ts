/**
 * Checks the configured Redis for BullMQ requirements (PROVIDER_FACTS Q1, ADR-006):
 * reachable (TLS for rediss://), version >= 6.2, maxmemory-policy = noeviction.
 * Uses REDIS_URL from the environment (git-ignored .env.local). Prints no secrets.
 * Some managed providers block CONFIG GET; then the policy is reported as UNKNOWN.
 */
import { Redis } from 'ioredis';

async function main(): Promise<void> {
  const url = process.env.REDIS_URL;
  if (!url) {
    process.stdout.write('NOT EXECUTED: REDIS_URL is not set\n');
    process.exitCode = 2;
    return;
  }
  // ioredis enables TLS automatically for rediss:// URLs.
  const client = new Redis(url, { maxRetriesPerRequest: 1, lazyConnect: true });
  try {
    await client.connect();
    const pong = await client.ping();
    const info = await client.info('server');
    const version = /redis_version:([\d.]+)/.exec(info)?.[1] ?? 'unknown';
    let policy = 'UNKNOWN (CONFIG GET not permitted)';
    try {
      const res = (await client.config('GET', 'maxmemory-policy')) as string[];
      policy = res[1] ?? policy;
    } catch {
      /* provider blocks CONFIG */
    }
    const [maj = 0, min = 0] = version.split('.').map(Number);
    const versionOk = maj > 6 || (maj === 6 && min >= 2);
    const policyOk = policy === 'noeviction';
    process.stdout.write(
      `ping=${pong} version=${version} (${versionOk ? 'ok' : 'TOO OLD'}) maxmemory-policy=${policy} (${policyOk ? 'ok' : 'CHECK'})\n`,
    );
    process.exitCode = pong === 'PONG' && versionOk && policyOk ? 0 : 1;
  } finally {
    client.disconnect();
  }
}

main().catch((err: unknown) => {
  process.stdout.write(`FAIL: ${err instanceof Error ? err.name : 'error'}\n`);
  process.exitCode = 1;
});

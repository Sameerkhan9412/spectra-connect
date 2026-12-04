/**
 * Redis infrastructure check for BullMQ (6c; PROVIDER_FACTS Q1, ADR-006).
 *
 *   pnpm --filter @spectra/worker redis:check                (dev:  REDIS_URL from .env.local)
 *   pnpm --filter @spectra/worker redis:check -- --target=test (test: REDIS_TEST_URL from .env.integration.local)
 *
 * Checks TLS (rediss:// with certificate validation), authentication, version >= 6.2, the
 * eviction policy, and a BullMQ round trip (an immediate job, a delayed job and a duplicate
 * job ID) in a temporary queue under the target's key prefix (spectra-dev / spectra-test,
 * D-073), which it deletes afterwards. It never runs
 * FLUSHDB/FLUSHALL. Prints no secrets: host, versions, counts and policy only.
 * Some managed providers (Upstash) block CONFIG GET; the policy is then reported as UNKNOWN and
 * must be confirmed in the provider console (eviction switched off).
 */
import { Queue, QueueEvents, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { loadCheckEnv } from '../../../../scripts/load-local-env.mjs';
import { checkRedisTarget, redisConnectionFromUrl } from '../redis';

/** Environment key prefix (D-073): the check's keys live under the target's own prefix. */
const PREFIX_FOR = { dev: 'spectra-dev', test: 'spectra-test' } as const;
let PREFIX: string = PREFIX_FOR.dev;
let failed = 0;
function record(name: string, ok: boolean | null, detail: string): void {
  if (ok === false) failed += 1;
  process.stdout.write(`${ok === null ? 'INFO' : ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}\n`);
}

function redact(text: string): string {
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<uri redacted>');
}

async function bullmqRoundTrip(url: string): Promise<void> {
  const connection = redisConnectionFromUrl(url);
  const name = `infra-check-${Date.now()}`;
  const queue = new Queue(name, { connection, prefix: PREFIX });
  const events = new QueueEvents(name, { connection, prefix: PREFIX });
  const seen: string[] = [];
  const worker = new Worker(
    name,
    (job) => {
      seen.push(job.name);
      return Promise.resolve({ ok: true });
    },
    { connection, prefix: PREFIX, concurrency: 2 },
  );
  try {
    await Promise.all([queue.waitUntilReady(), events.waitUntilReady(), worker.waitUntilReady()]);
    const t0 = Date.now();
    const a = await queue.add('immediate', { synthetic: true }, { jobId: 'check-immediate' });
    await queue.add('immediate', { synthetic: true }, { jobId: 'check-immediate' }); // duplicate
    const d = await queue.add(
      'delayed',
      { synthetic: true },
      { jobId: 'check-delayed', delay: 1500 },
    );
    await a.waitUntilFinished(events, 20_000);
    await d.waitUntilFinished(events, 20_000);
    const waited = Date.now() - t0;
    record('bullmq producer/consumer', seen.includes('immediate'), `processed=${seen.join(',')}`);
    record(
      'bullmq delayed job',
      seen.includes('delayed') && waited >= 1400,
      `ran after ~${waited} ms (delay 1500 ms)`,
    );
    record(
      'bullmq duplicate job ID',
      seen.filter((n) => n === 'immediate').length === 1,
      `same jobId added twice, processed ${seen.filter((n) => n === 'immediate').length} time(s)`,
    );
  } finally {
    await worker.close();
    await events.close();
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
  }
}

async function main(): Promise<void> {
  const target = process.argv.includes('--target=test') ? 'test' : 'dev';
  const varName = target === 'dev' ? 'REDIS_URL' : 'REDIS_TEST_URL';
  loadCheckEnv(target);
  const url = process.env[varName];
  if (!url) {
    process.stdout.write(`NOT EXECUTED: ${varName} is not set\n`);
    process.exitCode = 2;
    return;
  }
  PREFIX = PREFIX_FOR[target];
  const t = checkRedisTarget(url);
  process.stdout.write(`target=${target} host=${t.host} prefix=${PREFIX}\n`);
  // Same options as the worker: TLS (certificate validation on) for rediss://.
  const opts = redisConnectionFromUrl(url) as Record<string, unknown>;
  const client = new Redis({ ...opts, maxRetriesPerRequest: 1, lazyConnect: true });
  try {
    await client.connect();
    record(
      'tls',
      t.local ? null : Boolean(opts.tls),
      t.local ? 'local server' : 'rediss:// with certificate validation',
    );
    const pong = await client.ping();
    record('authentication', pong === 'PONG', `ping=${pong}`);
    const info = await client.info('server');
    const version = /redis_version:([\d.]+)/.exec(info)?.[1] ?? 'unknown';
    const [maj = 0, min = 0] = version.split('.').map(Number);
    record('version >= 6.2', maj > 6 || (maj === 6 && min >= 2), version);
    let policy = 'UNKNOWN';
    try {
      const res = (await client.config('GET', 'maxmemory-policy')) as string[];
      policy = res[1] ?? policy;
    } catch {
      /* provider blocks CONFIG */
    }
    if (policy === 'UNKNOWN') {
      record(
        'eviction policy',
        null,
        'CONFIG GET not permitted: confirm "Eviction" is OFF in the provider console',
      );
    } else {
      record('eviction policy', policy === 'noeviction', `maxmemory-policy=${policy}`);
    }
    const mem = await client.info('memory').catch(() => '');
    const used = /used_memory_human:(\S+)/.exec(mem)?.[1];
    record('usage (memory)', null, used ? `used=${used}` : 'not reported by provider');
    await bullmqRoundTrip(url);
    // Nothing may remain under the check prefix.
    let cursor = '0';
    let leftover = 0;
    do {
      const [next, keys] = await client.scan(
        cursor,
        'MATCH',
        `${PREFIX}:infra-check-*`,
        'COUNT',
        1000,
      );
      cursor = next;
      leftover += keys.length;
    } while (cursor !== '0');
    record(
      'cleanup',
      leftover === 0,
      `${leftover} check key(s) left under ${PREFIX}:infra-check-*`,
    );
  } finally {
    client.disconnect();
  }
  process.stdout.write(failed ? `RESULT: FAIL (${failed} check(s))\n` : 'RESULT: PASS\n');
  process.exitCode = failed ? 1 : 0;
}

main().catch((err: unknown) => {
  const name = err instanceof Error ? err.name : 'error';
  const msg = err instanceof Error ? redact(err.message).slice(0, 300) : '';
  process.stdout.write(`FAIL: ${name}: ${msg}\n`);
  process.exitCode = 1;
});

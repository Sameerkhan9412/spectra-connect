import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * D-073: development and tests share one Redis database, so no code may ever wipe it.
 * Fails if any source file calls FLUSHALL or FLUSHDB (method call or command string).
 */
const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
const SKIP = new Set(['node_modules', '.next', '.turbo', 'dist', 'coverage', '.git']);
const CALL = /\.(flushall|flushdb)\s*\(|['"`](flushall|flushdb)['"`]/i;

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx|mts|mjs|js)$/.test(name) && !name.endsWith('no-flush.test.ts')) out.push(p);
  }
  return out;
}

describe('no Redis FLUSHALL / FLUSHDB (D-073)', () => {
  it('no source file wipes a Redis database', () => {
    const files = [
      ...sources(join(ROOT, 'apps')),
      ...sources(join(ROOT, 'packages')),
      ...sources(join(ROOT, 'scripts')),
    ];
    expect(files.length).toBeGreaterThan(50);
    const offenders = files
      .filter((f) => CALL.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f));
    expect(offenders).toEqual([]);
  });
});

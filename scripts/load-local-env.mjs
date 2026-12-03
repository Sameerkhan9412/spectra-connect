// Loads the git-ignored repository-root `.env.local` (created by `pnpm dev:secrets`) so the web
// app and the worker share the same development secrets. Values already in the environment win.
// Nothing is loaded for tests (they pass explicit values) or outside development.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const file = join(dirname(fileURLToPath(import.meta.url)), '..', '.env.local');

/** @returns {string | null} the file loaded, or null */
export function loadLocalEnv(env = process.env) {
  // Development only: never for tests, staging/production, or any NODE_ENV=production process
  // (including `next build`) — 5d review 5d-13.
  if (
    (env.APP_ENV ?? 'development') !== 'development' ||
    env.NODE_ENV === 'test' ||
    env.NODE_ENV === 'production'
  ) {
    return null;
  }
  if (!existsSync(file)) return null;
  for (const [k, v] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) {
    if (env[k] === undefined) env[k] = v;
  }
  return file;
}

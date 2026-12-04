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

/** Env files for the infrastructure checks (6c). `dev` = `.env.local`, `test` = `.env.integration.local`. */
export const CHECK_ENV_FILES = { dev: '.env.local', test: '.env.integration.local' };

/**
 * Loads the git-ignored file for an infrastructure check target. Values already in the
 * environment win. Never prints values. @returns {string | null} the file loaded, or null
 */
export function loadCheckEnv(target, env = process.env) {
  const name = CHECK_ENV_FILES[target];
  if (!name) throw new Error(`unknown target "${String(target)}" (use dev or test)`);
  const path = join(dirname(file), name);
  if (!existsSync(path)) return null;
  for (const [k, v] of Object.entries(parseEnv(readFileSync(path, 'utf8')))) {
    if (env[k] === undefined) env[k] = v;
  }
  return path;
}

import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { E2E_ENV, E2E_MONGO_PORT, E2E_PORT, E2E_SINK_DIR, E2E_WORKER_HEALTH_PORT } from './e2e/env';

/**
 * 6e close-out: the media journeys in a real browser against the REAL Cloudinary free account.
 * Run only with `pnpm test:cloudinary:browser`; never part of the default E2E run. Credentials come
 * from the git-ignored .env.local and are passed to the two processes, never printed. MongoDB is
 * the in-memory test database; the scanner is the simulated one (R58).
 */
// Only CLOUDINARY_URL is taken from .env.local. The rest of that file (payment keys, database
// connection, providers) must NOT reach the test servers, so nothing is loaded into process.env
// except this one value, which the spec also needs for its cleanup step.
const envFile = fileURLToPath(new URL('../../.env.local', import.meta.url));
const cloud = existsSync(envFile)
  ? (parseEnv(readFileSync(envFile, 'utf8')).CLOUDINARY_URL ?? '')
  : (process.env.CLOUDINARY_URL ?? '');
if (!cloud) throw new Error('CLOUDINARY_URL is not set in .env.local');
process.env.CLOUDINARY_URL = cloud;
const MEDIA = { MEDIA_STORAGE: 'cloudinary', CLOUDINARY_URL: cloud, SCANNER: 'mock' };

export default defineConfig({
  testDir: './e2e-live',
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: { baseURL: `http://localhost:${E2E_PORT}`, trace: 'retain-on-failure' },
  projects: [{ name: 'desktop', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: `pnpm --filter @spectra/database dev:mongo --memory --port ${E2E_MONGO_PORT}`,
      port: E2E_MONGO_PORT,
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: `pnpm exec next start --port ${E2E_PORT}`,
      url: `http://localhost:${E2E_PORT}/api/health/live`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: { ...E2E_ENV, ...MEDIA },
    },
    {
      command: 'pnpm --filter @spectra/worker start',
      url: `http://127.0.0.1:${E2E_WORKER_HEALTH_PORT}/health/live`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        ...E2E_ENV,
        ...MEDIA,
        WORKER_HEALTH_PORT: String(E2E_WORKER_HEALTH_PORT),
        EMAIL_SINK_DIR: fileURLToPath(new URL(`./${E2E_SINK_DIR}`, import.meta.url)),
      },
    },
  ],
});

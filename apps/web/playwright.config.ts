import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';
import { E2E_ENV, E2E_MONGO_PORT, E2E_PORT, E2E_SINK_DIR, E2E_WORKER_HEALTH_PORT } from './e2e/env';

/**
 * E2E tests against a production build (`next start`) plus the worker, with an in-memory MongoDB
 * replica set (project-local binary). Browsers are installed project-locally (D-037). No external
 * services; the secrets in e2e/env.ts are throwaway test values, not real credentials.
 */
export { E2E_SINK_DIR };

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${E2E_PORT}`,
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    {
      name: 'mobile-360',
      use: { ...devices['Desktop Chrome'], viewport: { width: 360, height: 740 } },
    },
  ],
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
      env: E2E_ENV,
    },
    {
      // The worker processes webhooks and queued imports/exports (5d).
      command: 'pnpm --filter @spectra/worker start',
      url: `http://127.0.0.1:${E2E_WORKER_HEALTH_PORT}/health/live`,
      reuseExistingServer: false,
      timeout: 120_000,
      // The worker sends owner notices into the same sink folder the tests read.
      env: {
        ...E2E_ENV,
        WORKER_HEALTH_PORT: String(E2E_WORKER_HEALTH_PORT),
        EMAIL_SINK_DIR: fileURLToPath(new URL(`./${E2E_SINK_DIR}`, import.meta.url)),
      },
    },
  ],
});

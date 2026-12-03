import { defineConfig, devices } from '@playwright/test';

/**
 * E2E tests against a production build (`next start`) with an in-memory MongoDB replica set
 * (project-local binary). Browsers are installed project-locally (D-037). No external
 * services; secrets below are throwaway test values, not real credentials.
 */
const PORT = 3100;
const MONGO_PORT = 27078;

export const E2E_SINK_DIR = '.email-sink-e2e';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${PORT}`,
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
      command: `pnpm --filter @spectra/database dev:mongo --memory --port ${MONGO_PORT}`,
      port: MONGO_PORT,
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: `pnpm exec next start --port ${PORT}`,
      url: `http://localhost:${PORT}/api/health/live`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        APP_ENV: 'test',
        APP_BASE_URL: `http://localhost:${PORT}`,
        MONGODB_URI: `mongodb://127.0.0.1:${MONGO_PORT}/spectra_e2e?replicaSet=rs0`,
        BETTER_AUTH_SECRET: 'e2e-only-better-auth-secret-not-real-0000',
        TOKEN_HMAC_KEY: 'e2e-only-token-hmac-key-not-real-000000000',
        EMAIL_SINK_DIR: E2E_SINK_DIR,
      },
    },
  ],
});

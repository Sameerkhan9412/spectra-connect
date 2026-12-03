import { defineConfig, devices } from '@playwright/test';

/**
 * E2E smoke tests against a production build (`next start`). Browsers are installed
 * project-locally by setting PLAYWRIGHT_BROWSERS_PATH=0 (D-037). No external services.
 */
const PORT = 3100;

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
  webServer: {
    command: `pnpm exec next start --port ${PORT}`,
    url: `http://localhost:${PORT}/api/health/live`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});

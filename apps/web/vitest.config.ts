import { defineConfig } from 'vitest/config';

// Unit tests only; Playwright E2E specs in e2e/ run with `pnpm test:e2e`.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
  },
});

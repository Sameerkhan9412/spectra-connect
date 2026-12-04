import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Keep the MongoDB test binary inside the project (D-037), shared with the install step.
const downloadDir = fileURLToPath(
  new URL('../../node_modules/.cache/mongodb-memory-server', import.meta.url),
);

export default defineConfig({
  test: {
    env: { MONGOMS_DOWNLOAD_DIR: downloadDir },
    // Atlas mode (6c): network round trips and free-tier throttling need longer limits.
    testTimeout: process.env.SPECTRA_TEST_DB === 'atlas' ? 600_000 : 120_000,
    hookTimeout: 180_000,
    // Integration tests share one in-memory replica set per file; run files serially.
    fileParallelism: false,
  },
});

import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const downloadDir = fileURLToPath(
  new URL('../../node_modules/.cache/mongodb-memory-server', import.meta.url),
);

export default defineConfig({
  test: {
    env: { MONGOMS_DOWNLOAD_DIR: downloadDir },
    // Atlas mode (6c): network round trips and free-tier throttling need longer limits.
    testTimeout: process.env.SPECTRA_TEST_DB === 'atlas' ? 600_000 : 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});

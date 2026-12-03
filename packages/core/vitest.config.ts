import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const downloadDir = fileURLToPath(
  new URL('../../node_modules/.cache/mongodb-memory-server', import.meta.url),
);

export default defineConfig({
  test: {
    env: { MONGOMS_DOWNLOAD_DIR: downloadDir },
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});

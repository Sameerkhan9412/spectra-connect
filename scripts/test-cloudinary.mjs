// Runs the Cloudinary adapter against the real free account (6e). Needs CLOUDINARY_URL in the
// git-ignored .env.local. Synthetic files only; they are deleted at the end. Prints no secrets.
//   pnpm test:cloudinary
import { spawnSync } from 'node:child_process';

const env = { ...process.env, SPECTRA_CLOUDINARY_LIVE: '1', NODE_ENV: 'test' };
const r = spawnSync(
  'pnpm',
  ['--filter', '@spectra/media', 'exec', 'vitest', 'run', 'src/cloudinary.testmode.test.ts'],
  { env, stdio: 'inherit', shell: process.platform === 'win32' },
);
if (r.status !== 0) process.exit(r.status ?? 1);

// The application's media service against the same account (in-memory MongoDB).
const app = spawnSync(
  'pnpm',
  [
    '--filter',
    '@spectra/core',
    'exec',
    'vitest',
    'run',
    'src/media/media.integration.test.ts',
    '-t',
    'real Cloudinary',
  ],
  { env, stdio: 'inherit', shell: process.platform === 'win32' },
);
process.exit(app.status ?? 1);

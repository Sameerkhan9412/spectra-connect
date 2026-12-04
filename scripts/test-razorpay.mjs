// Runs the Razorpay adapter against the real Razorpay TEST MODE API (6d, D-076). Needs test keys
// in the git-ignored .env.local; the suite refuses anything but a rzp_test_ key. Prints no secrets.
//   pnpm test:razorpay
import { spawnSync } from 'node:child_process';

const env = { ...process.env, SPECTRA_RAZORPAY_TESTMODE: '1', NODE_ENV: 'test' };
const r = spawnSync(
  'pnpm',
  ['--filter', '@spectra/payments', 'exec', 'vitest', 'run', 'src/razorpay.testmode.test.ts'],
  { env, stdio: 'inherit', shell: process.platform === 'win32' },
);
process.exit(r.status ?? 1);

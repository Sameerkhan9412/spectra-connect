/**
 * Razorpay test-mode credential check (6d). Reads the git-ignored `.env.local`, refuses anything
 * but a test key, and makes one read-only API call. Prints no key, secret or response body.
 *   pnpm --filter @spectra/payments check:razorpay
 */
import { loadCheckEnv } from '../../../../scripts/load-local-env.mjs';
import { RazorpayProvider } from '../razorpay';
import { PaymentsProviderError } from '../types';

function line(status: 'PASS' | 'FAIL' | 'WARN' | 'INFO', name: string, detail: string) {
  process.stdout.write(`${status.padEnd(5)} ${name}: ${detail}\n`);
}

async function main(): Promise<void> {
  const file = loadCheckEnv('dev');
  const id = process.env.RAZORPAY_KEY_ID ?? '';
  const secret = process.env.RAZORPAY_KEY_SECRET ?? '';
  if (!id || !secret) {
    process.stdout.write(
      `NOT EXECUTED: RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be set (${file ? 'not in' : 'no'} .env.local)\n`,
    );
    process.exitCode = 2;
    return;
  }
  let failed = false;
  if (id.startsWith('rzp_live_')) {
    line('FAIL', 'key mode', 'a LIVE key was found. Remove it: only test keys are allowed (D-076)');
    process.exitCode = 1;
    return;
  }
  const testKey = /^rzp_test_[A-Za-z0-9]+$/.test(id);
  line(
    testKey ? 'PASS' : 'FAIL',
    'key mode',
    testKey ? 'test key (rzp_test_…)' : 'not a rzp_test_ key',
  );
  failed ||= !testKey;
  const provider = process.env.PAYMENTS_PROVIDER ?? 'mock';
  line(
    provider === 'razorpay-test' ? 'PASS' : 'WARN',
    'PAYMENTS_PROVIDER',
    provider === 'razorpay-test'
      ? 'razorpay-test'
      : `${provider} (set razorpay-test to use Razorpay in the app)`,
  );
  const wh = process.env.PAYMENTS_WEBHOOK_SECRET ?? '';
  line(
    wh.length >= 16 ? 'PASS' : 'FAIL',
    'PAYMENTS_WEBHOOK_SECRET',
    wh.length >= 16 ? 'set (16+ characters)' : 'missing or shorter than 16 characters',
  );
  failed ||= wh.length < 16;
  if (testKey) {
    const started = Date.now();
    try {
      await new RazorpayProvider({ keyId: id, keySecret: secret }).ping();
      line('PASS', 'API authentication', `read-only call succeeded in ${Date.now() - started} ms`);
    } catch (err) {
      failed = true;
      const status = err instanceof PaymentsProviderError ? (err.status ?? 'network') : 'error';
      line(
        'FAIL',
        'API authentication',
        status === 401
          ? 'Razorpay refused the key pair (401). Check both values were copied from Test Mode'
          : `call failed (${String(status)})`,
      );
    }
  }
  process.stdout.write(`RESULT: ${failed ? 'FAIL' : 'PASS'}\n`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((err: unknown) => {
  process.stdout.write(`FAIL: ${err instanceof Error ? err.name : 'error'}\n`);
  process.exitCode = 1;
});

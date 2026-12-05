import { describe, expect, it } from 'vitest';
import { DEV_DB, getOnlyFetch, refuseUnsafeEnv } from './verify-6d-session';

describe('6d reconciliation script safety', () => {
  it('refuses every non-GET call to the payments provider', async () => {
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE', 'post']) {
      await expect(getOnlyFetch('https://api.razorpay.example/v1/x', { method })).rejects.toThrow(
        /read-only tool: refused/,
      );
    }
  });

  it('runs only against a test-mode setup outside production', () => {
    const ok = {
      APP_ENV: 'development',
      PAYMENTS_PROVIDER: 'razorpay-test',
      RAZORPAY_KEY_ID: 'rzp_test_Abc123',
      MONGODB_URI: 'mongodb://127.0.0.1:27017/spectra_dev',
    };
    expect(refuseUnsafeEnv(ok)).toBeNull();
    expect(refuseUnsafeEnv({ ...ok, APP_ENV: 'production' })).toMatch(/not allowed/);
    expect(refuseUnsafeEnv({ ...ok, APP_ENV: 'Staging' })).toMatch(/not allowed/);
    expect(refuseUnsafeEnv({ ...ok, PAYMENTS_PROVIDER: 'razorpay-live' })).toMatch(/razorpay-test/);
    expect(refuseUnsafeEnv({ ...ok, RAZORPAY_KEY_ID: 'rzp_live_Abc123' })).toMatch(/test key/);
    expect(refuseUnsafeEnv({ ...ok, MONGODB_URI: undefined })).toMatch(/MONGODB_URI/);
    expect(refuseUnsafeEnv({ ...ok, NODE_ENV: 'production' })).toMatch(/NODE_ENV/);
    expect(DEV_DB.test('spectra-saas')).toBe(true);
    expect(DEV_DB.test('spectra_dev')).toBe(true);
    expect(DEV_DB.test('admin')).toBe(false);
    expect(DEV_DB.test('billing')).toBe(false);
  });
});

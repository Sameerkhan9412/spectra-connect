/**
 * Throwaway values for the E2E environment only (an in-memory database that is discarded after
 * the run). Not credentials for any real service.
 */
export const E2E_PORT = 3100;
export const E2E_MONGO_PORT = 27078;
export const E2E_WORKER_HEALTH_PORT = 3901;
export const E2E_SINK_DIR = '.email-sink-e2e';
export const E2E_META_APP_SECRET = 'e2e-only-meta-app-secret-not-real';
export const E2E_WEBHOOK_VERIFY_TOKEN = 'e2e-only-verify-token-not-real';
export const E2E_PAYMENTS_WEBHOOK_SECRET = 'e2e-only-payments-webhook-secret-not-real';

export const E2E_ENV: Record<string, string> = {
  APP_ENV: 'test',
  APP_BASE_URL: `http://localhost:${E2E_PORT}`,
  MONGODB_URI: `mongodb://127.0.0.1:${E2E_MONGO_PORT}/spectra_e2e?replicaSet=rs0`,
  BETTER_AUTH_SECRET: 'e2e-only-better-auth-secret-not-real-0000',
  TOKEN_HMAC_KEY: 'e2e-only-token-hmac-key-not-real-000000000',
  // 32 bytes, base64 ("e2e-only-data-key-not-real-00000").
  DATA_ENCRYPTION_KEY: Buffer.from('e2e-only-data-key-not-real-00000').toString('base64'),
  META_APP_SECRET: E2E_META_APP_SECRET,
  META_WEBHOOK_VERIFY_TOKEN: E2E_WEBHOOK_VERIFY_TOKEN,
  EMAIL_SINK_DIR: E2E_SINK_DIR,
  PAYMENTS_WEBHOOK_SECRET: E2E_PAYMENTS_WEBHOOK_SECRET,
  // Synthetic (fake) message prices for tests only; refused in production (D-006).
  BILLING_ALLOW_SYNTHETIC_PRICING: 'true',
};

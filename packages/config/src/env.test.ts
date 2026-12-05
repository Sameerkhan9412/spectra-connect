import { describe, expect, it } from 'vitest';
import { ConfigError, loadServerConfig, whatsappSettings } from './env';

describe('loadServerConfig', () => {
  it('uses safe defaults: mock adapters, live modes off', () => {
    const cfg = loadServerConfig({});
    expect(cfg.WHATSAPP_PROVIDER).toBe('mock');
    expect(cfg.PAYMENTS_PROVIDER).toBe('mock');
    expect(cfg.LIVE_SENDING_ENABLED).toBe(false);
    expect(cfg.LIVE_PAYMENTS_ENABLED).toBe(false);
    expect(cfg.BRAND_NAME).toBe('Spectra Connect');
  });

  it('rejects meta-cloud without the live-sending flag (BR-024)', () => {
    expect(() => loadServerConfig({ WHATSAPP_PROVIDER: 'meta-cloud' })).toThrow(ConfigError);
    expect(
      loadServerConfig({
        WHATSAPP_PROVIDER: 'meta-cloud',
        LIVE_SENDING_ENABLED: 'true',
        PAYMENTS_PROVIDER: 'razorpay-test',
        RAZORPAY_KEY_ID: 'rzp_test_abc',
        RAZORPAY_KEY_SECRET: 'secret123',
        PAYMENTS_WEBHOOK_SECRET: 'w'.repeat(16),
        WHATSAPP_RECIPIENT_ALLOWLIST: '+919876543210',
      }).WHATSAPP_PROVIDER,
    ).toBe('meta-cloud');
  });

  it('6b: meta-cloud outside production needs a recipient allowlist; settings are validated', () => {
    const base = {
      WHATSAPP_PROVIDER: 'meta-cloud',
      LIVE_SENDING_ENABLED: 'true',
      PAYMENTS_PROVIDER: 'razorpay-test',
      RAZORPAY_KEY_ID: 'rzp_test_abc',
      RAZORPAY_KEY_SECRET: 'secret123',
      PAYMENTS_WEBHOOK_SECRET: 'w'.repeat(16),
    };
    expect(() => loadServerConfig(base)).toThrow(/WHATSAPP_RECIPIENT_ALLOWLIST/);
    expect(() => loadServerConfig({ ...base, WHATSAPP_RECIPIENT_ALLOWLIST: '9876543210' })).toThrow(
      /E.164/,
    );
    expect(() =>
      loadServerConfig({
        ...base,
        WHATSAPP_RECIPIENT_ALLOWLIST: '+919876543210',
        WHATSAPP_GRAPH_API_VERSION: 'latest',
      }),
    ).toThrow(/v23.0/);
    const cfg = loadServerConfig({
      ...base,
      WHATSAPP_RECIPIENT_ALLOWLIST: ' +919876543210, +14155550100 ',
    });
    expect(whatsappSettings(cfg)).toEqual({
      provider: 'meta-cloud',
      meta: {
        graphApiVersion: 'v23.0',
        timeoutMs: 15000,
        recipientAllowlist: ['+919876543210', '+14155550100'],
      },
    });
    expect(whatsappSettings(loadServerConfig({})).meta.recipientAllowlist).toBeNull();
  });

  it('allows razorpay-live only in production with the flag (PLAT-004)', () => {
    expect(() =>
      loadServerConfig({ PAYMENTS_PROVIDER: 'razorpay-live', LIVE_PAYMENTS_ENABLED: 'true' }),
    ).toThrow(/APP_ENV=production/);
    expect(() =>
      loadServerConfig({ APP_ENV: 'production', PAYMENTS_PROVIDER: 'razorpay-live' }),
    ).toThrow(ConfigError);
  });

  it('rejects mock adapters and synthetic pricing in production', () => {
    const err = (() => {
      try {
        loadServerConfig({ APP_ENV: 'production', BILLING_ALLOW_SYNTHETIC_PRICING: 'true' });
      } catch (e) {
        return e as ConfigError;
      }
      throw new Error('expected ConfigError');
    })();
    expect(err.issues.some((i) => i.startsWith('BILLING_ALLOW_SYNTHETIC_PRICING'))).toBe(true);
    expect(err.issues.some((i) => i.startsWith('WHATSAPP_PROVIDER'))).toBe(true);
  });

  it('validates URI formats and never echoes values in errors', () => {
    // Synthetic value assembled at runtime so no credential-shaped literal is committed.
    const secret = ['postgres', '//user', 'SuperSecret@host/db'].join(':');
    try {
      loadServerConfig({ MONGODB_URI: secret });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).toContain('MONGODB_URI');
      expect((e as Error).message).not.toContain('SuperSecret');
    }
  });

  it('6c-S02: application processes never point at a spectra_test database', () => {
    const uri = (db: string) => ['mongodb+srv', '//cluster0.example.net/' + db].join(':');
    expect(() => loadServerConfig({ MONGODB_URI: uri('spectra_test') })).toThrow(ConfigError);
    expect(() =>
      loadServerConfig({ MONGODB_URI: uri('spectra_test_x'), APP_ENV: 'staging' }),
    ).toThrow(ConfigError);
    expect(loadServerConfig({ MONGODB_URI: uri('spectra-saas') }).MONGODB_URI).toBe(
      uri('spectra-saas'),
    );
    expect(
      loadServerConfig({ MONGODB_URI: uri('spectra_test'), APP_ENV: 'test' }).MONGODB_URI,
    ).toBe(uri('spectra_test'));
  });

  it('rejects non-boolean flag values', () => {
    expect(() => loadServerConfig({ LIVE_SENDING_ENABLED: 'yes' })).toThrow(ConfigError);
  });
  it('forbids the dev email sink and requires explicit IP headers outside development (5b R4/R5)', () => {
    const issues = (() => {
      try {
        loadServerConfig({
          APP_ENV: 'staging',
          BETTER_AUTH_SECRET: 'x'.repeat(32),
          TOKEN_HMAC_KEY: 'y'.repeat(32),
        });
      } catch (e) {
        return (e as ConfigError).issues;
      }
      return [];
    })();
    expect(issues.some((i) => i.startsWith('EMAIL'))).toBe(true);
    expect(issues.some((i) => i.startsWith('AUTH_IP_HEADERS'))).toBe(true);
  });

  it('razorpay providers need keys of the matching mode and a webhook secret (5e)', () => {
    const issues = (env: Record<string, string>) => {
      try {
        loadServerConfig(env);
        return [];
      } catch (e) {
        return (e as ConfigError).issues;
      }
    };
    const missing = issues({ PAYMENTS_PROVIDER: 'razorpay-test' });
    for (const k of ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'PAYMENTS_WEBHOOK_SECRET'])
      expect(missing.some((i) => i.startsWith(k))).toBe(true);
    const liveKey = issues({
      PAYMENTS_PROVIDER: 'razorpay-test',
      RAZORPAY_KEY_ID: 'rzp_live_abc',
      RAZORPAY_KEY_SECRET: 'secret123',
      PAYMENTS_WEBHOOK_SECRET: 'w'.repeat(16),
    });
    expect(liveKey).toEqual(['RAZORPAY_KEY_ID: razorpay-test needs a test key (rzp_test_…)']);
    expect(
      issues({
        PAYMENTS_PROVIDER: 'razorpay-test',
        RAZORPAY_KEY_ID: 'rzp_test_abc',
        RAZORPAY_KEY_SECRET: 'secret123',
        PAYMENTS_WEBHOOK_SECRET: 'w'.repeat(16),
      }),
    ).toEqual([]);
    expect(
      issues({ BILLING_RECHARGE_MIN_PAISE: '900', BILLING_RECHARGE_MAX_PAISE: '800' }),
    ).toHaveLength(1);
    // 6d-S01: free test-mode payments never fund production (or unrestricted real sends).
    const testKeys = {
      PAYMENTS_PROVIDER: 'razorpay-test',
      RAZORPAY_KEY_ID: 'rzp_test_abc',
      RAZORPAY_KEY_SECRET: 'secret123',
      PAYMENTS_WEBHOOK_SECRET: 'w'.repeat(16),
    };
    expect(issues({ ...testKeys, APP_ENV: 'production', NODE_ENV: 'production' })).toContain(
      'PAYMENTS_PROVIDER: razorpay-test is not allowed with APP_ENV=production',
    );
    expect(
      issues({ ...testKeys, APP_ENV: 'staging', WHATSAPP_PROVIDER: 'meta-cloud' }).some((i) =>
        i.startsWith('WHATSAPP_RECIPIENT_ALLOWLIST'),
      ),
    ).toBe(true);
  });

  it('forbids the simulated scanner and a short recovery delay in staging (D-057, AUTH-012)', () => {
    const issues = (env: Record<string, string>) => {
      try {
        loadServerConfig(env);
        return [];
      } catch (e) {
        return (e as ConfigError).issues;
      }
    };
    const staging = issues({ APP_ENV: 'staging', MFA_RECOVERY_DELAY_HOURS: '1' });
    expect(staging.some((i) => i.startsWith('SCANNER'))).toBe(true);
    expect(staging.some((i) => i.startsWith('MFA_RECOVERY_DELAY_HOURS'))).toBe(true);
    const prod = issues({ APP_ENV: 'production' });
    expect(prod.some((i) => i.startsWith('SCANNER'))).toBe(true);
    // Development keeps the simulated scanner and may shorten the delay for local testing.
    expect(issues({ MFA_RECOVERY_DELAY_HOURS: '1' })).toEqual([]);
    expect(
      issues({ ADMIN_ADJUSTMENT_EXPIRY_DAYS: '0' }).some((i) => i.startsWith('ADMIN_ADJUSTMENT')),
    ).toBe(true);
    const cfg = loadServerConfig({});
    expect(cfg.ADMIN_ADJUSTMENT_EXPIRY_DAYS).toBe(7);
    expect(cfg.MFA_RECOVERY_DELAY_HOURS).toBe(24);
  });

  it('requires APP_ENV when NODE_ENV=production (5b R11)', () => {
    expect(() => loadServerConfig({ NODE_ENV: 'production' })).toThrow(/APP_ENV/);
  });
});

import { describe, expect, it } from 'vitest';
import { ConfigError, loadServerConfig } from './env';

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
      loadServerConfig({ WHATSAPP_PROVIDER: 'meta-cloud', LIVE_SENDING_ENABLED: 'true' })
        .WHATSAPP_PROVIDER,
    ).toBe('meta-cloud');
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

  it('rejects non-boolean flag values', () => {
    expect(() => loadServerConfig({ LIVE_SENDING_ENABLED: 'yes' })).toThrow(ConfigError);
  });
});

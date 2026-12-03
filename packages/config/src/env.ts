import { z } from 'zod';

/**
 * Server-side configuration, validated once at startup (PLAT-003). Missing or invalid
 * required values fail fast. Live sending and live payments are approval-gated and
 * off by default (PLAT-004, BR-024).
 */

const boolFromEnv = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

const serverSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    APP_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    BRAND_NAME: z.string().min(1).max(60).default('Spectra Connect'),
    APP_BASE_URL: z.url().default('http://localhost:3000'),

    MONGODB_URI: z
      .string()
      .regex(/^mongodb(\+srv)?:\/\//, 'must be a mongodb:// or mongodb+srv:// URI')
      .optional(),
    REDIS_URL: z
      .string()
      .regex(/^rediss?:\/\//, 'must be a redis:// or rediss:// URL')
      .optional(),

    WHATSAPP_PROVIDER: z.enum(['mock', 'meta-cloud']).default('mock'),
    PAYMENTS_PROVIDER: z.enum(['mock', 'razorpay-test', 'razorpay-live']).default('mock'),
    MEDIA_STORAGE: z.enum(['mock', 'cloudinary']).default('mock'),
    SCANNER: z.enum(['mock', 'clamav']).default('mock'),
    EMAIL: z.enum(['sink', 'provider']).default('sink'),

    LIVE_SENDING_ENABLED: boolFromEnv,
    LIVE_PAYMENTS_ENABLED: boolFromEnv,
    BILLING_ALLOW_SYNTHETIC_PRICING: boolFromEnv,

    /** Better Auth signing/encryption secret (ADR-004); ≥ 32 random characters. */
    BETTER_AUTH_SECRET: z.string().min(32).optional(),
    /** Key for keyed hashes: invitation tokens, lockout keys (LLD §13); ≥ 32 characters. */
    TOKEN_HMAC_KEY: z.string().min(32).optional(),
    /** Comma-separated client-IP headers set (and overwritten) by your proxy (5a F10). */
    AUTH_IP_HEADERS: z.string().optional(),
    /** Comma-separated trusted proxy IPs/CIDRs; empty = trust single-value headers only. */
    AUTH_TRUSTED_PROXIES: z.string().optional(),
    /** Dev/test email sink folder (NOTIF-001); never used in production. */
    EMAIL_SINK_DIR: z.string().default('.email-sink'),

    /** App-level encryption for provider tokens and webhook payloads (WA-005, SEC-006): base64, 32 bytes. */
    DATA_ENCRYPTION_KEY: z
      .string()
      .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64-encoded')
      .optional(),
    /** Identifier stored with every ciphertext so keys can rotate. */
    DATA_ENCRYPTION_KEY_ID: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,32}$/)
      .default('k1'),
    /** Previous keys still accepted for decryption during rotation: `id:base64,id:base64`. */
    DATA_ENCRYPTION_OLD_KEYS: z.string().optional(),
    /** Meta app secret: verifies `X-Hub-Signature-256` (WA-006). With the mock provider, any dev value. */
    META_APP_SECRET: z.string().min(16).optional(),
    /** Token for the webhook GET handshake (WA-006). */
    META_WEBHOOK_VERIFY_TOKEN: z.string().min(16).optional(),
    /** Port for the worker's liveness endpoint (optional). */
    WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  })
  .superRefine((cfg, ctx) => {
    // Real WhatsApp sends need an explicit, documented approval flag (BR-024).
    if (cfg.WHATSAPP_PROVIDER === 'meta-cloud' && !cfg.LIVE_SENDING_ENABLED) {
      ctx.addIssue({
        code: 'custom',
        path: ['WHATSAPP_PROVIDER'],
        message: 'meta-cloud requires LIVE_SENDING_ENABLED=true (approval-gated)',
      });
    }
    if (cfg.LIVE_SENDING_ENABLED && cfg.WHATSAPP_PROVIDER !== 'meta-cloud') {
      ctx.addIssue({
        code: 'custom',
        path: ['LIVE_SENDING_ENABLED'],
        message: 'LIVE_SENDING_ENABLED is only meaningful with WHATSAPP_PROVIDER=meta-cloud',
      });
    }
    // Live payments only in production with the explicit flag (PLAT-004).
    if (cfg.PAYMENTS_PROVIDER === 'razorpay-live') {
      if (!cfg.LIVE_PAYMENTS_ENABLED || cfg.APP_ENV !== 'production') {
        ctx.addIssue({
          code: 'custom',
          path: ['PAYMENTS_PROVIDER'],
          message: 'razorpay-live requires APP_ENV=production and LIVE_PAYMENTS_ENABLED=true',
        });
      }
    }
    if (cfg.LIVE_PAYMENTS_ENABLED && cfg.PAYMENTS_PROVIDER !== 'razorpay-live') {
      ctx.addIssue({
        code: 'custom',
        path: ['LIVE_PAYMENTS_ENABLED'],
        message: 'LIVE_PAYMENTS_ENABLED is only meaningful with PAYMENTS_PROVIDER=razorpay-live',
      });
    }
    // Synthetic pricing never in production (BILLING_DESIGN §3.1, D-006).
    if (cfg.APP_ENV === 'production' && cfg.BILLING_ALLOW_SYNTHETIC_PRICING) {
      ctx.addIssue({
        code: 'custom',
        path: ['BILLING_ALLOW_SYNTHETIC_PRICING'],
        message: 'synthetic pricing is not allowed in production',
      });
    }
    // Secrets must be explicit outside development and test.
    if (cfg.APP_ENV === 'production' || cfg.APP_ENV === 'staging') {
      for (const key of [
        'BETTER_AUTH_SECRET',
        'TOKEN_HMAC_KEY',
        'DATA_ENCRYPTION_KEY',
        'META_APP_SECRET',
        'META_WEBHOOK_VERIFY_TOKEN',
      ] as const) {
        if (!cfg[key])
          ctx.addIssue({ code: 'custom', path: [key], message: 'required outside development' });
      }
    }
    // 5b R4/R5: no dev email sink and explicit client-IP configuration outside development.
    if (cfg.APP_ENV === 'production' || cfg.APP_ENV === 'staging') {
      if (cfg.EMAIL === 'sink') {
        ctx.addIssue({
          code: 'custom',
          path: ['EMAIL'],
          message: 'the dev email sink is not allowed outside development',
        });
      }
      if (!cfg.AUTH_IP_HEADERS) {
        ctx.addIssue({
          code: 'custom',
          path: ['AUTH_IP_HEADERS'],
          message: 'required outside development (headers your proxy overwrites)',
        });
      }
    }
    // Mock adapters are never allowed in production.
    if (cfg.APP_ENV === 'production') {
      for (const key of [
        'WHATSAPP_PROVIDER',
        'PAYMENTS_PROVIDER',
        'MEDIA_STORAGE',
        'SCANNER',
      ] as const) {
        if (cfg[key] === 'mock') {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: 'mock adapters are not allowed in production',
          });
        }
      }
    }
  });

export type ServerConfig = z.infer<typeof serverSchema>;

export class ConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    // Only variable names and rule messages are reported, never values (they may be secrets).
    super(`Invalid configuration:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

export function loadServerConfig(
  env: Record<string, string | undefined> = process.env,
): ServerConfig {
  // 5b R11: a production process must state its environment explicitly.
  // (The Next.js build step also runs with NODE_ENV=production; it is not a running process.)
  if (
    env.NODE_ENV === 'production' &&
    !env.APP_ENV &&
    env.NEXT_PHASE !== 'phase-production-build'
  ) {
    throw new ConfigError(['APP_ENV: required when NODE_ENV=production']);
  }
  const result = serverSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  return Object.freeze(result.data);
}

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
    WHATSAPP_PROVIDER: z.enum(['mock', 'meta-cloud']).default('mock'),
    PAYMENTS_PROVIDER: z.enum(['mock', 'razorpay-test', 'razorpay-live']).default('mock'),
    MEDIA_STORAGE: z.enum(['mock', 'cloudinary']).default('mock'),
    SCANNER: z.enum(['mock', 'clamav']).default('mock'),
    EMAIL: z.enum(['sink', 'provider']).default('sink'),

    LIVE_SENDING_ENABLED: boolFromEnv,
    /** Graph API version for the meta-cloud adapter (6b) [VERIFY 6g]. */
    WHATSAPP_GRAPH_API_VERSION: z
      .string()
      .regex(/^v\d{1,2}\.\d$/, 'must look like v23.0')
      .default('v23.0'),
    /**
     * Comma-separated E.164 numbers the meta-cloud adapter may message (D-069). Required outside
     * production; in production, when set, it still restricts sends.
     */
    WHATSAPP_RECIPIENT_ALLOWLIST: z
      .string()
      .max(4000)
      .optional()
      .transform((v) =>
        v === undefined || v.trim() === ''
          ? undefined
          : v
              .split(',')
              .map((n) => n.trim())
              .filter(Boolean),
      )
      .pipe(
        z
          .array(
            z.string().regex(/^\+[1-9]\d{7,14}$/, 'each entry must be E.164, e.g. +919876543210'),
          )
          .max(100)
          .optional(),
      ),
    /** Per-request timeout for Graph API calls (ms). */
    WHATSAPP_HTTP_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(15_000),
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
    /** Razorpay API key (test mode: `rzp_test_…`). Required with a razorpay provider. */
    RAZORPAY_KEY_ID: z
      .string()
      .regex(/^rzp_(test|live)_[A-Za-z0-9]+$/)
      .optional(),
    RAZORPAY_KEY_SECRET: z.string().min(8).optional(),
    /** Verifies payment webhooks (`X-Razorpay-Signature`); with the mock provider it signs simulated deliveries. */
    PAYMENTS_WEBHOOK_SECRET: z.string().min(16).optional(),
    /** GST on recharges and subscription payments, in basis points. PLACEHOLDER (NEEDS LEGAL REVIEW, BR-023). */
    BILLING_GST_RATE_BPS: z.coerce.number().int().min(0).max(10_000).default(1800),
    /** Recharge limits in paise (BR-013, PROVISIONAL): ₹500 minimum, ₹1,00,000 maximum. */
    BILLING_RECHARGE_MIN_PAISE: z.coerce.number().int().min(100).default(50_000),
    BILLING_RECHARGE_MAX_PAISE: z.coerce.number().int().min(100).default(10_000_000),
    /** R1 plan price in paise, GST-exclusive (BILL-001, PROVISIONAL): ₹1,999 per month. */
    BILLING_PLAN_PRICE_PAISE: z.coerce.number().int().min(0).default(199_900),
    /**
     * Internal escalation ages for unresolved refunds, in hours (R52, D-078). They are not
     * provider settlement promises.
     */
    REFUND_WARN_HOURS: z.coerce.number().int().min(1).max(720).default(24),
    REFUND_ESCALATE_HOURS: z.coerce.number().int().min(1).max(720).default(72),
    REFUND_URGENT_HOURS: z.coerce.number().int().min(1).max(2160).default(168),
    /** Customers are told about funds held longer than this (D-078). */
    HELD_FUNDS_NOTICE_HOURS: z.coerce.number().int().min(1).max(720).default(24),
    /** `cloudinary://key:secret@cloud` (MEDIA_STORAGE=cloudinary; secret, never logged). */
    CLOUDINARY_URL: z
      .string()
      .regex(
        /^cloudinary:\/\/[^:]+:[^@]+@[a-z0-9_-]+$/i,
        'must look like cloudinary://key:secret@cloud',
      )
      .optional(),
    /** clamd host and port (SCANNER=clamav, ADR-008): a private, isolated container. */
    CLAMAV_HOST: z.string().min(1).optional(),
    CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
    /** Wallet adjustments above this (paise) need a second platform admin (U-06): ₹10,000. */
    ADMIN_DUAL_APPROVAL_PAISE: z
      .string()
      .regex(/^\d{1,12}$/, 'whole paise')
      .default('1000000'),
    /** Pending wallet adjustments expire undecided after this many days (P6-6, default 7). */
    ADMIN_ADJUSTMENT_EXPIRY_DAYS: z.coerce.number().int().min(1).max(90).default(7),
    /** Owner two-factor recovery takes effect this many hours after approval (AUTH-012, 24). */
    MFA_RECOVERY_DELAY_HOURS: z.coerce.number().int().min(1).max(168).default(24),
    /** D-065 recovery limits (secure defaults; bounded so they cannot be switched off). */
    MFA_RECOVERY_ADMIN_DAILY_MAX: z.coerce.number().int().min(1).max(10).default(3),
    MFA_RECOVERY_LOOKUPS_DAILY_MAX: z.coerce.number().int().min(1).max(20).default(5),
    MFA_RECOVERY_PERSON_30D_MAX: z.coerce.number().int().min(1).max(10).default(3),
    /** D-064: ticket evidence deleted at most this many days after the case closes. */
    MFA_RECOVERY_EVIDENCE_DAYS: z.coerce.number().int().min(1).max(30).default(30),
    /** D-066: advance notice before a price change takes effect (days, default 7). */
    PRICE_CHANGE_NOTICE_DAYS: z.coerce.number().int().min(1).max(90).default(7),
    /** Media storage per organization in MB (MEDIA-009). PLACEHOLDER until plans set it. */
    MEDIA_QUOTA_MB: z.coerce.number().int().min(1).max(1_000_000).default(1024),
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
    // D-069: outside production, the real adapter may only message allow-listed numbers.
    if (
      cfg.WHATSAPP_PROVIDER === 'meta-cloud' &&
      cfg.APP_ENV !== 'production' &&
      !cfg.WHATSAPP_RECIPIENT_ALLOWLIST?.length
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['WHATSAPP_RECIPIENT_ALLOWLIST'],
        message: 'meta-cloud outside production requires WHATSAPP_RECIPIENT_ALLOWLIST',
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
    if (cfg.PAYMENTS_PROVIDER !== 'mock') {
      for (const key of [
        'RAZORPAY_KEY_ID',
        'RAZORPAY_KEY_SECRET',
        'PAYMENTS_WEBHOOK_SECRET',
      ] as const) {
        if (!cfg[key]) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `required with ${cfg.PAYMENTS_PROVIDER}`,
          });
        }
      }
      const live = cfg.PAYMENTS_PROVIDER === 'razorpay-live';
      if (cfg.RAZORPAY_KEY_ID && cfg.RAZORPAY_KEY_ID.startsWith('rzp_live_') !== live) {
        ctx.addIssue({
          code: 'custom',
          path: ['RAZORPAY_KEY_ID'],
          message: live
            ? 'razorpay-live needs a live key'
            : 'razorpay-test needs a test key (rzp_test_…)',
        });
      }
    }
    // 6d-S01: test-mode payments are free (public test cards), so they must never fund a
    // production platform. Outside production, meta-cloud already needs the recipient allowlist.
    if (cfg.PAYMENTS_PROVIDER === 'razorpay-test' && cfg.APP_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYMENTS_PROVIDER'],
        message: 'razorpay-test is not allowed with APP_ENV=production',
      });
    }
    // 5e-S06: simulated payments could fund real (billable) WhatsApp sends.
    if (cfg.PAYMENTS_PROVIDER === 'mock' && cfg.WHATSAPP_PROVIDER !== 'mock') {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYMENTS_PROVIDER'],
        message: 'the mock payments provider is only allowed with WHATSAPP_PROVIDER=mock',
      });
    }
    if (
      cfg.REFUND_WARN_HOURS >= cfg.REFUND_ESCALATE_HOURS ||
      cfg.REFUND_ESCALATE_HOURS >= cfg.REFUND_URGENT_HOURS
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['REFUND_ESCALATE_HOURS'],
        message: 'refund thresholds must increase: warn < escalate < urgent',
      });
    }
    if (cfg.BILLING_RECHARGE_MIN_PAISE > cfg.BILLING_RECHARGE_MAX_PAISE) {
      ctx.addIssue({
        code: 'custom',
        path: ['BILLING_RECHARGE_MIN_PAISE'],
        message: 'minimum is above the maximum',
      });
    }
    if (cfg.LIVE_PAYMENTS_ENABLED && cfg.PAYMENTS_PROVIDER !== 'razorpay-live') {
      ctx.addIssue({
        code: 'custom',
        path: ['LIVE_PAYMENTS_ENABLED'],
        message: 'LIVE_PAYMENTS_ENABLED is only meaningful with PAYMENTS_PROVIDER=razorpay-live',
      });
    }
    // Synthetic pricing never in production (BILLING_DESIGN §3.1, D-006).
    // 6c-S02: application processes never point at a test database (the Atlas test harness
    // drops its collections), and tests never point at the application database.
    if (cfg.MONGODB_URI) {
      const db = /^mongodb(?:\+srv)?:\/\/(?:.*@)?[^/?]+\/([^?]*)/.exec(cfg.MONGODB_URI)?.[1] ?? '';
      if (cfg.APP_ENV !== 'test' && db.toLowerCase().startsWith('spectra_test')) {
        ctx.addIssue({
          code: 'custom',
          path: ['MONGODB_URI'],
          message: 'the application database must not be a spectra_test database',
        });
      }
    }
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
        'PAYMENTS_WEBHOOK_SECRET',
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
    if (cfg.MEDIA_STORAGE === 'cloudinary' && !cfg.CLOUDINARY_URL) {
      ctx.addIssue({
        code: 'custom',
        path: ['CLOUDINARY_URL'],
        message: 'required with MEDIA_STORAGE=cloudinary',
      });
    }
    if (cfg.SCANNER === 'clamav' && !cfg.CLAMAV_HOST) {
      ctx.addIssue({
        code: 'custom',
        path: ['CLAMAV_HOST'],
        message: 'required with SCANNER=clamav',
      });
    }
    // D-057: the simulated scanner is for development and test only. Staging is where real
    // scanning is verified (ADR-008), so it must run the real scanner too.
    if (cfg.APP_ENV === 'staging' && cfg.SCANNER === 'mock') {
      ctx.addIssue({
        code: 'custom',
        path: ['SCANNER'],
        message: 'the simulated scanner is not allowed in staging',
      });
    }
    // The 24-hour recovery delay is a security control (AUTH-012); only test runs may shorten
    // it below 24 hours.
    if (
      (cfg.APP_ENV === 'production' || cfg.APP_ENV === 'staging') &&
      cfg.MFA_RECOVERY_DELAY_HOURS < 24
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['MFA_RECOVERY_DELAY_HOURS'],
        message: 'must be at least 24 outside development',
      });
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

/** WhatsApp adapter settings (6b): selection plus the meta-cloud options. */
export function whatsappSettings(cfg: ServerConfig) {
  return {
    provider: cfg.WHATSAPP_PROVIDER,
    meta: {
      graphApiVersion: cfg.WHATSAPP_GRAPH_API_VERSION,
      timeoutMs: cfg.WHATSAPP_HTTP_TIMEOUT_MS,
      recipientAllowlist: cfg.WHATSAPP_RECIPIENT_ALLOWLIST ?? null,
    },
  };
}

/** Billing settings derived from validated configuration (shared by the web app and the worker). */
export function billingSettings(cfg: ServerConfig) {
  return {
    provider: cfg.PAYMENTS_PROVIDER,
    ...(cfg.RAZORPAY_KEY_ID ? { razorpayKeyId: cfg.RAZORPAY_KEY_ID } : {}),
    ...(cfg.RAZORPAY_KEY_SECRET ? { razorpayKeySecret: cfg.RAZORPAY_KEY_SECRET } : {}),
    gstRateBps: cfg.BILLING_GST_RATE_BPS,
    rechargeMinPaise: BigInt(cfg.BILLING_RECHARGE_MIN_PAISE),
    rechargeMaxPaise: BigInt(cfg.BILLING_RECHARGE_MAX_PAISE),
    planPricePaise: BigInt(cfg.BILLING_PLAN_PRICE_PAISE),
    allowSyntheticPricing: cfg.BILLING_ALLOW_SYNTHETIC_PRICING,
    monitoring: {
      refundWarnMs: cfg.REFUND_WARN_HOURS * 3600_000,
      refundEscalateMs: cfg.REFUND_ESCALATE_HOURS * 3600_000,
      refundUrgentMs: cfg.REFUND_URGENT_HOURS * 3600_000,
      heldFundsNoticeMs: cfg.HELD_FUNDS_NOTICE_HOURS * 3600_000,
    },
    production: cfg.APP_ENV === 'production',
    webhookSecret: cfg.PAYMENTS_WEBHOOK_SECRET ?? '',
    priceChangeNoticeMs: cfg.PRICE_CHANGE_NOTICE_DAYS * 24 * 3600_000,
  };
}

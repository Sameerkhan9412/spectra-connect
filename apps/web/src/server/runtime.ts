import 'server-only';
import { createAuth, createIdentityAdmin, type Auth } from '@spectra/auth';
import { billingSettings, whatsappSettings, type ServerConfig } from '@spectra/config';
import {
  createBillingDeps,
  createCampaignDeps,
  createInboxDeps,
  registerAdminModels,
  registerNotificationModels,
  registerRateLimitModels,
  type RateLimitModels,
  queueAccountEmail,
  queueSealedEmail,
  type AdminDeps,
  type NotifyDeps,
  createMediaAdapters,
  createMediaDeps,
  ensureDefaultPlan,
  onCrossTenantAccess,
  registerContactModels,
  registerCoreModels,
  registerOutboxModel,
  registerWhatsAppModels,
  secretBoxFromConfig,
  seedSyntheticPricing,
  type BillingDeps,
  type CampaignDeps,
  type InboxDeps,
  type MediaDeps,
  type ContactsDeps,
  type CoreModels,
  type TenancyDeps,
  type WhatsAppDeps,
} from '@spectra/core';
import { createDbConnection } from '@spectra/database';
import { createLogger, type Logger } from '@spectra/logger';
import { createWhatsAppProvider } from '@spectra/whatsapp';
import { ObjectId, type Db } from 'mongodb';
import type { Connection } from 'mongoose';
import { serverConfig } from '@/lib/server-config';
import { createSinkSender, PermanentEmailError } from '@spectra/email';
import { randomUUID } from 'node:crypto';

export interface Runtime {
  config: ServerConfig;
  log: Logger;
  conn: Connection;
  db: Db;
  models: CoreModels;
  auth: Auth;
  authSecret: string;
  tokenKey: string;
  /**
   * Token-link emails (verification, reset, invitation). Sent at once; if the transport fails
   * the message is queued encrypted and retried by the worker until its link expires (FS-46).
   */
  mailer: { send(msg: MailerMessage): Promise<void> };
  /** Notification centre and queued email (NOTIF-001/002). */
  notify: NotifyDeps;
  /** Client-IP header list as configured (5b R5/R9). */
  ipHeaders: string[];
  tenancy: TenancyDeps;
  contacts: ContactsDeps;
  whatsapp: WhatsAppDeps;
  billing: BillingDeps;
  campaigns: CampaignDeps;
  inbox: InboxDeps;
  media: MediaDeps;
  admin: AdminDeps;
  /** Shared limits for all web processes (6c, D-074). */
  limits: RateLimitModels;
  /** Mock storage (development and test only) for the mock upload route; null otherwise. */
  mockMedia: ReturnType<typeof createMediaAdapters>['mock'];
  /** GET handshake token for the webhook endpoint (WA-006). */
  webhookVerifyToken: string;
}

export interface MailerMessage {
  to: string;
  subject: string;
  url: string;
  kind: 'verification' | 'password_reset' | 'invitation';
  /** When the link stops working; queued retries are dropped after it. */
  expiresAt: Date;
}

const globalForRuntime = globalThis as unknown as {
  __spectraRuntime?: Promise<Runtime> | undefined;
};

/**
 * Secrets shared with the worker must be configured explicitly (a random per-process fallback
 * would make the web app and the worker disagree on hashes and ciphertexts). For development:
 * `pnpm dev:secrets` writes them to the git-ignored root .env.local.
 */
function secret(cfg: ServerConfig, key: keyof ServerConfig): string {
  const value = cfg[key];
  if (typeof value === 'string' && value) return value;
  throw new Error(`${String(key)} is not set. For local development run: pnpm dev:secrets`);
}

async function createRuntime(): Promise<Runtime> {
  const config = serverConfig();
  const log = createLogger({
    name: 'web',
    level: config.LOG_LEVEL,
    base: { app: 'web', env: config.APP_ENV },
  });
  if (!config.MONGODB_URI) {
    throw new Error(
      'MONGODB_URI is not set. For local development run: pnpm --filter @spectra/database dev:mongo',
    );
  }
  const conn = await createDbConnection(config.MONGODB_URI, {
    autoIndex: config.APP_ENV !== 'production',
    appName: 'spectra-web',
  });
  const models = registerCoreModels(conn);
  const contactModels = registerContactModels(conn);
  const waModels = registerWhatsAppModels(conn);
  const outbox = registerOutboxModel(conn);
  const box = secretBoxFromConfig({
    key: secret(config, 'DATA_ENCRYPTION_KEY'),
    keyId: config.DATA_ENCRYPTION_KEY_ID,
    oldKeys: config.DATA_ENCRYPTION_OLD_KEYS,
  });
  const billing = createBillingDeps({
    conn,
    core: models,
    outbox,
    webhooks: waModels.WebhookEvent,
    box,
    now: () => new Date(),
    settings: {
      ...billingSettings(config),
      webhookSecret: secret(config, 'PAYMENTS_WEBHOOK_SECRET'),
    },
    log,
  });
  if (config.APP_ENV !== 'production') await conn.syncIndexes();
  const db = conn.db as unknown as Db;

  // Every cross-tenant access is logged (5a F5: the guard refuses access without an observer).
  onCrossTenantAccess((info) => log.info({ crossTenant: info }, 'cross-tenant access'));

  const authSecret = secret(config, 'BETTER_AUTH_SECRET');
  const tokenKey = secret(config, 'TOKEN_HMAC_KEY');
  // 5b R4: the file sink is only for development/test; any other mode fails closed until a
  // provider adapter exists (ADR-007, Phase 6f). Config validation also forbids the sink outside
  // development.
  if (config.EMAIL !== 'sink') throw new Error('No email provider adapter is configured');
  const sender = createSinkSender(config.EMAIL_SINK_DIR);
  const notify: NotifyDeps = {
    core: models,
    n: registerNotificationModels(conn),
    outbox,
    now: () => new Date(),
    box,
    log,
  };
  const mailer = {
    async send(m: MailerMessage) {
      const msg = {
        to: m.to,
        subject: m.subject,
        url: m.url,
        text: `${m.subject}\n\n${m.url}\n\nIf you did not ask for this, you can ignore this email.`,
        kind: m.kind,
        idempotencyKey: randomUUID(),
      };
      try {
        const r = await sender.send(msg);
        // The link carries a token and the address is personal data: neither is logged (SEC-008).
        log.info({ kind: m.kind, ref: r.id }, 'account email sent');
      } catch (err) {
        if (err instanceof PermanentEmailError) throw err;
        log.warn({ kind: m.kind }, 'account email failed; queued for retry');
        await queueSealedEmail(notify, msg, m.expiresAt);
      }
    },
  };
  const split = (v: string | undefined) =>
    (v ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  // Development default: a single-value X-Forwarded-For (production must configure explicitly).
  const ipHeaders = config.AUTH_IP_HEADERS ? split(config.AUTH_IP_HEADERS) : ['x-forwarded-for'];
  const auth = createAuth({
    db,
    client: conn.getClient() as never,
    secret: authSecret,
    tokenKey,
    baseURL: config.APP_BASE_URL,
    brandName: config.BRAND_NAME,
    production: config.APP_ENV === 'production',
    ipAddressHeaders: ipHeaders,
    trustedProxies: split(config.AUTH_TRUSTED_PROXIES),
    log: (level, message) => {
      const lvl = level === 'success' ? 'info' : level;
      log[lvl]({ source: 'better-auth' }, message);
    },
    mailer: {
      sendVerification: (to, url) =>
        mailer.send({
          to,
          subject: `Verify your email for ${config.BRAND_NAME}`,
          url,
          kind: 'verification',
          expiresAt: new Date(Date.now() + 24 * 3600_000),
        }),
      sendPasswordReset: (to, url) =>
        mailer.send({
          to,
          subject: `Reset your ${config.BRAND_NAME} password`,
          url,
          kind: 'password_reset',
          expiresAt: new Date(Date.now() + 3600_000),
        }),
      securityNotice: (userId, kind) =>
        queueAccountEmail(
          outbox,
          null,
          { userId, kind, dedupKey: `${kind}:${userId}:${randomUUID()}` },
          new Date(),
        ),
    },
  });

  const tenancy: TenancyDeps = {
    conn,
    models,
    now: () => new Date(),
    tokenKey,
    // AUTH-007: a member who loses access or privileges loses all sessions immediately.
    onAccessReduced: async (userId) => {
      if (ObjectId.isValid(userId))
        await db.collection('session').deleteMany({ userId: new ObjectId(userId) });
    },
  };

  const contacts: ContactsDeps = {
    conn,
    core: models,
    contacts: contactModels,
    now: () => new Date(),
    tokenKey,
    outbox,
    box,
  };
  const whatsapp: WhatsAppDeps = {
    conn,
    core: models,
    wa: waModels,
    outbox,
    contacts,
    provider: createWhatsAppProvider(config.WHATSAPP_PROVIDER, {
      meta: {
        ...whatsappSettings(config).meta,
        // Never logs tokens or full numbers; fields are codes, trace IDs and masked numbers.
        log: (level, msg, fields) => log[level](fields, msg),
      },
    }),
    providerName: config.WHATSAPP_PROVIDER,
    box,
    now: () => new Date(),
    metaAppSecret: secret(config, 'META_APP_SECRET'),
    log,
  };

  const campaigns = createCampaignDeps(whatsapp, billing);
  const inbox = createInboxDeps(whatsapp, campaigns, {
    allowSimulation: config.APP_ENV === 'development' || config.APP_ENV === 'test',
  });
  // Platform admin console (5i). Owner emails are queued and sent by the worker (owner.notify).
  const admin: AdminDeps = {
    conn,
    core: models,
    admin: registerAdminModels(conn),
    billing,
    campaigns,
    wa: waModels,
    outbox,
    now: () => new Date(),
    dualApprovalPaise: BigInt(config.ADMIN_DUAL_APPROVAL_PAISE),
    adjustmentExpiryMs: config.ADMIN_ADJUSTMENT_EXPIRY_DAYS * 24 * 3600_000,
    mfaRecoveryDelayMs: config.MFA_RECOVERY_DELAY_HOURS * 3600_000,
    mfaRecoveryLimits: {
      requestsPerAdminPerDay: config.MFA_RECOVERY_ADMIN_DAILY_MAX,
      failedLookupsPerAdminPerDay: config.MFA_RECOVERY_LOOKUPS_DAILY_MAX,
      requestsPerPersonPer30Days: config.MFA_RECOVERY_PERSON_30D_MAX,
      evidenceRetentionDays: config.MFA_RECOVERY_EVIDENCE_DAYS,
    },
    identity: createIdentityAdmin(db),
    log,
  };
  const adapters = createMediaAdapters(config, conn, tokenKey);
  const media = createMediaDeps(whatsapp, campaigns, inbox, {
    storage: adapters.storage,
    scanner: adapters.scanner,
    env: config.APP_ENV,
    quotaBytes: config.MEDIA_QUOTA_MB * 1024 * 1024,
    storageMaxBytes: adapters.storageMaxBytes,
    log,
  });
  const limits = registerRateLimitModels(conn);
  if (config.APP_ENV !== 'production') await conn.syncIndexes();
  await db.collection('session_state').createIndex({ sessionId: 1 }, { unique: true });
  // Development fixtures: the provisional R1 plan and clearly synthetic message prices (only
  // with BILLING_ALLOW_SYNTHETIC_PRICING, which configuration refuses in production).
  await ensureDefaultPlan(billing);
  await seedSyntheticPricing(billing, {
    actor: { kind: 'system', job: 'dev-seed' },
    correlationId: 'startup',
  });
  log.info(
    { whatsappProvider: config.WHATSAPP_PROVIDER, paymentsProvider: config.PAYMENTS_PROVIDER },
    'web runtime ready',
  );
  return {
    config,
    log,
    conn,
    db,
    models,
    auth,
    authSecret,
    tokenKey,
    mailer,
    notify,
    ipHeaders,
    tenancy,
    contacts,
    whatsapp,
    billing,
    campaigns,
    inbox,
    media,
    mockMedia: adapters.mock,
    admin,
    limits,
    webhookVerifyToken: secret(config, 'META_WEBHOOK_VERIFY_TOKEN'),
  };
}

/** Process-wide runtime (cached across dev hot reloads). */
export function getRuntime(): Promise<Runtime> {
  globalForRuntime.__spectraRuntime ??= createRuntime().catch((err: unknown) => {
    globalForRuntime.__spectraRuntime = undefined;
    throw err;
  });
  return globalForRuntime.__spectraRuntime;
}

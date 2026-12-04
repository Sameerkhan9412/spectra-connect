import { createServer } from 'node:http';
import {
  billingSettings,
  ConfigError,
  loadServerConfig,
  whatsappSettings,
  type ServerConfig,
} from '@spectra/config';
import {
  createBillingDeps,
  createCampaignDeps,
  createInboxDeps,
  createMediaAdapters,
  createMediaDeps,
  createJobHandlers,
  registerAdminModels,
  registerNotificationModels,
  type AdminDeps,
  type NotifyDeps,
  onCrossTenantAccess,
  registerContactModels,
  registerCoreModels,
  registerOutboxModel,
  registerWhatsAppModels,
  registerBillingModels,
  registerCampaignModels,
  registerInboxModels,
  runDueEvents,
  safeErrorText,
  scheduleRecurringJobs,
  secretBoxFromConfig,
} from '@spectra/core';
import { createIdentityAdmin } from '@spectra/auth';
import { createDbConnection } from '@spectra/database';
import { createSinkSender } from '@spectra/email';
import { createLogger } from '@spectra/logger';
import { createWhatsAppProvider } from '@spectra/whatsapp';
import mongoose from 'mongoose';
import { loadLocalEnv } from '../../../scripts/load-local-env.mjs';
import { startLoop } from './loop';
import { createShutdown } from './shutdown';

/**
 * Worker entry point (ADR-001, ADR-013). Runs the transactional outbox: webhook processing
 * (WhatsApp and payments), mock provider deliveries, queued contact imports and exports, refunds,
 * and the recurring billing jobs (payment sweeper, subscription renewals, reservation deadlines,
 * reconciliation). MongoDB is the source of truth for pending work; the worker polls it directly
 * until Redis is provisioned (D-047), then BullMQ fan-out is added.
 */

function required(
  cfg: ServerConfig,
  key: 'TOKEN_HMAC_KEY' | 'DATA_ENCRYPTION_KEY' | 'META_APP_SECRET' | 'PAYMENTS_WEBHOOK_SECRET',
): string {
  const v = cfg[key];
  if (!v) {
    throw new ConfigError([
      `${key}: required by the worker (for development run: pnpm dev:secrets)`,
    ]);
  }
  return v;
}

async function main(): Promise<void> {
  loadLocalEnv();
  let config: ServerConfig;
  try {
    config = loadServerConfig();
    if (!config.MONGODB_URI) throw new ConfigError(['MONGODB_URI: required by the worker']);
    for (const k of [
      'TOKEN_HMAC_KEY',
      'DATA_ENCRYPTION_KEY',
      'META_APP_SECRET',
      'PAYMENTS_WEBHOOK_SECRET',
    ] as const)
      required(config, k);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }

  const log = createLogger({
    name: 'worker',
    level: config.LOG_LEVEL,
    base: { app: 'worker', env: config.APP_ENV },
  });
  const shutdown = createShutdown(30_000);

  const conn = await createDbConnection(config.MONGODB_URI, {
    autoIndex: config.APP_ENV !== 'production',
    appName: 'spectra-worker',
  });
  shutdown.register({ name: 'mongodb', close: () => conn.close() });
  const core = registerCoreModels(conn);
  const contactModels = registerContactModels(conn);
  const wa = registerWhatsAppModels(conn);
  const outbox = registerOutboxModel(conn);
  registerBillingModels(conn);
  registerCampaignModels(conn);
  registerInboxModels(conn);
  const adminModels = registerAdminModels(conn);
  const notificationModels = registerNotificationModels(conn);
  if (config.APP_ENV !== 'production') await conn.syncIndexes();
  onCrossTenantAccess((info) => log.info({ crossTenant: info }, 'cross-tenant access'));

  const now = () => new Date();
  const tokenKey = required(config, 'TOKEN_HMAC_KEY');
  const box = secretBoxFromConfig({
    key: required(config, 'DATA_ENCRYPTION_KEY'),
    keyId: config.DATA_ENCRYPTION_KEY_ID,
    oldKeys: config.DATA_ENCRYPTION_OLD_KEYS,
  });
  const contacts = { conn, core, contacts: contactModels, now, tokenKey, outbox, box };
  const billing = createBillingDeps({
    conn,
    core,
    outbox,
    webhooks: wa.WebhookEvent,
    box,
    now,
    settings: billingSettings(config),
    log,
  });
  const waDeps = {
    conn,
    core,
    wa,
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
    now,
    metaAppSecret: required(config, 'META_APP_SECRET'),
    log,
  };
  // Campaign engine (5f); also wires message-status and template-category webhook effects.
  const campaigns = createCampaignDeps(waDeps, billing);
  // Inbox (5g): inbound message storage, single sends, realtime events.
  const inbox = createInboxDeps(waDeps, campaigns);
  // Media (5h): storage and scanner adapters per configuration (mock in development).
  const adapters = createMediaAdapters(config, conn, tokenKey);
  const media = createMediaDeps(waDeps, campaigns, inbox, {
    storage: adapters.storage,
    scanner: adapters.scanner,
    env: config.APP_ENV,
    quotaBytes: config.MEDIA_QUOTA_MB * 1024 * 1024,
    storageMaxBytes: adapters.storageMaxBytes,
    log,
  });
  // NOTIF-001/002 (ADR-007): the dev sink until a provider adapter exists (Phase 6f); config
  // forbids the sink outside development, so other modes fail closed here.
  // 6a-B08: without an email adapter the worker still runs money and webhook jobs; email jobs
  // fail and retry (then dead-letter) until the provider adapter is configured.
  const sender = config.EMAIL === 'sink' ? createSinkSender(config.EMAIL_SINK_DIR) : null;
  if (!sender) log.warn('no email provider adapter is configured; email jobs will retry');
  const identity = createIdentityAdmin(conn.db as never, now);
  const notify: NotifyDeps = {
    core,
    n: notificationModels,
    outbox,
    now,
    directory: identity,
    ...(sender
      ? { email: { sender, brand: config.BRAND_NAME, baseUrl: config.APP_BASE_URL } }
      : {}),
    box,
    log,
  };
  // Platform admin jobs: adjustment and recovery expiry, scheduled two-factor recovery (6a).
  const admin: AdminDeps = {
    conn,
    core,
    admin: adminModels,
    billing,
    campaigns,
    wa,
    outbox,
    now,
    dualApprovalPaise: BigInt(config.ADMIN_DUAL_APPROVAL_PAISE),
    adjustmentExpiryMs: config.ADMIN_ADJUSTMENT_EXPIRY_DAYS * 24 * 3600_000,
    mfaRecoveryDelayMs: config.MFA_RECOVERY_DELAY_HOURS * 3600_000,
    mfaRecoveryLimits: {
      requestsPerAdminPerDay: config.MFA_RECOVERY_ADMIN_DAILY_MAX,
      failedLookupsPerAdminPerDay: config.MFA_RECOVERY_LOOKUPS_DAILY_MAX,
      requestsPerPersonPer30Days: config.MFA_RECOVERY_PERSON_30D_MAX,
      evidenceRetentionDays: config.MFA_RECOVERY_EVIDENCE_DAYS,
    },
    identity,
    log,
  };
  const handlers = createJobHandlers({
    billing,
    campaigns,
    inbox,
    media,
    notify,
    admin,
    tenancy: { conn, models: core, now, tokenKey, onAccessReduced: () => Promise.resolve() },
    wa: waDeps,
  });

  // Recurring jobs are enqueued at most every 30 s; each runs once per time bucket (dedup key).
  let lastScheduled = 0;
  const loop = startLoop(
    async () => {
      if (Date.now() - lastScheduled >= 30_000) {
        lastScheduled = Date.now();
        await scheduleRecurringJobs(outbox, now());
      }
      return runDueEvents(outbox, handlers, now, {
        onError: ({ type, eventId, attempts, dead, err }) =>
          log[dead ? 'error' : 'warn'](
            {
              type,
              eventId,
              attempts,
              dead,
              error: safeErrorText(err),
            },
            dead ? 'outbox event dead (needs operator replay)' : 'outbox event failed, will retry',
          ),
      });
    },
    {
      idleMs: 500,
      onError: (err) => log.error({ error: safeErrorText(err) }, 'outbox loop error'),
    },
  );
  shutdown.register({ name: 'outbox-loop', close: () => loop.stop() });

  if (config.WORKER_HEALTH_PORT) {
    const server = createServer((req, res) => {
      const ok = req.url === '/health/live' && conn.readyState === mongoose.STATES.connected;
      res.writeHead(ok ? 200 : 503, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify({ status: ok ? 'ok' : 'unavailable' }));
    });
    server.listen(config.WORKER_HEALTH_PORT, '127.0.0.1');
    shutdown.register({
      name: 'health',
      close: () => new Promise<void>((r) => server.close(() => r())),
    });
  }

  log.info(
    {
      whatsappProvider: config.WHATSAPP_PROVIDER,
      paymentsProvider: config.PAYMENTS_PROVIDER,
      transport: 'mongodb-polling',
    },
    'worker started',
  );

  const onSignal = (signal: NodeJS.Signals) => {
    log.info({ signal }, 'shutdown requested');
    void shutdown.shutdown().then((r) => {
      log.info(r, 'shutdown complete');
      process.exit(r.failed.length > 0 || r.timedOut ? 1 : 0);
    });
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
}

void main().catch((err: unknown) => {
  process.stderr.write(
    `worker failed to start: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});

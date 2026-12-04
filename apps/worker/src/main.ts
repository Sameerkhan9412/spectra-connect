import { createServer } from 'node:http';
import { billingSettings, ConfigError, loadServerConfig, type ServerConfig } from '@spectra/config';
import {
  createBillingDeps,
  createCampaignDeps,
  createInboxDeps,
  createMediaAdapters,
  createMediaDeps,
  ownerUserIds,
  createJobHandlers,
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
import { createDbConnection } from '@spectra/database';
import { createLogger } from '@spectra/logger';
import { createWhatsAppProvider } from '@spectra/whatsapp';
import mongoose from 'mongoose';
import { loadLocalEnv } from '../../../scripts/load-local-env.mjs';
import { createWorkerEmailSink } from './email-sink';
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
    provider: createWhatsAppProvider(config.WHATSAPP_PROVIDER),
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
  const mailSink = createWorkerEmailSink(config.EMAIL_SINK_DIR);
  const handlers = createJobHandlers({
    billing,
    campaigns,
    inbox,
    media,
    // 5i-S02: owner notices (suspension, support access), queued with the change and retried.
    notifyOwners: async (organizationId, subject, text) => {
      if (config.EMAIL !== 'sink') throw new Error('No email provider adapter is configured');
      const ids = (await ownerUserIds(core, organizationId)).filter((i) =>
        mongoose.isValidObjectId(i),
      );
      const users = await conn
        .db!.collection('user')
        .find(
          { _id: { $in: ids.map((i) => new mongoose.Types.ObjectId(i)) } },
          { projection: { email: 1 } },
        )
        .toArray();
      for (const u of users) {
        if (typeof u.email === 'string') {
          const file = await mailSink.send({
            to: u.email,
            subject,
            text,
            url: `${config.APP_BASE_URL}/app`,
          });
          log.info({ subject, sink: file }, 'owner notice written to dev sink');
        }
      }
    },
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

import { ConfigError, loadServerConfig } from '@spectra/config';
import { createLogger } from '@spectra/logger';
import { createShutdown } from './shutdown';

/**
 * Worker entry point (ADR-001, ADR-013). Phase 4 foundation: validates configuration,
 * sets up structured logging and graceful shutdown. Queues and processors are added in
 * Phase 5; MongoDB remains the source of truth for pending work, so the worker can start
 * without Redis and simply has nothing to consume yet.
 */
function main(): void {
  let config;
  try {
    config = loadServerConfig();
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

  log.info(
    {
      whatsappProvider: config.WHATSAPP_PROVIDER,
      paymentsProvider: config.PAYMENTS_PROVIDER,
      redisConfigured: Boolean(config.REDIS_URL),
      mongoConfigured: Boolean(config.MONGODB_URI),
    },
    'worker started (no queues registered in Phase 4)',
  );

  // Keep the process alive until a shutdown signal arrives.
  const keepAlive = setInterval(() => undefined, 60_000);
  shutdown.register({
    name: 'keep-alive',
    close: () => {
      clearInterval(keepAlive);
      return Promise.resolve();
    },
  });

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

main();

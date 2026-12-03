import 'server-only';
import { randomBytes } from 'node:crypto';
import { createAuth, type Auth } from '@spectra/auth';
import type { ServerConfig } from '@spectra/config';
import {
  onCrossTenantAccess,
  registerContactModels,
  registerCoreModels,
  type ContactsDeps,
  type CoreModels,
  type TenancyDeps,
} from '@spectra/core';
import { createDbConnection } from '@spectra/database';
import { createLogger, type Logger } from '@spectra/logger';
import { ObjectId, type Db } from 'mongodb';
import type { Connection } from 'mongoose';
import { serverConfig } from '@/lib/server-config';
import { createEmailSink } from './email-sink';

export interface Runtime {
  config: ServerConfig;
  log: Logger;
  conn: Connection;
  db: Db;
  models: CoreModels;
  auth: Auth;
  authSecret: string;
  tokenKey: string;
  /** Account email transport (dev sink only until a provider adapter exists, ADR-007). */
  mailer: { send(msg: { to: string; subject: string; url: string }): Promise<void> };
  /** Client-IP header list as configured (5b R5/R9). */
  ipHeaders: string[];
  tenancy: TenancyDeps;
  contacts: ContactsDeps;
}

const globalForRuntime = globalThis as unknown as {
  __spectraRuntime?: Promise<Runtime> | undefined;
};

/** Dev/test fallback secrets: random per process, never used outside development/test. */
function devSecret(value: string | undefined, cfg: ServerConfig): string {
  if (value) return value;
  if (cfg.APP_ENV === 'production' || cfg.APP_ENV === 'staging') {
    throw new Error('Missing required secret'); // also enforced by config validation
  }
  return randomBytes(32).toString('base64url');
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
  if (config.APP_ENV !== 'production') await conn.syncIndexes();
  const db = conn.db as unknown as Db;

  // Every cross-tenant access is logged (5a F5: the guard refuses access without an observer).
  onCrossTenantAccess((info) => log.info({ crossTenant: info }, 'cross-tenant access'));

  const authSecret = devSecret(config.BETTER_AUTH_SECRET, config);
  const tokenKey = devSecret(config.TOKEN_HMAC_KEY, config);
  // 5b R4: the file sink is only for development/test; any other mode fails closed until a
  // provider adapter exists (ADR-007). Config validation also forbids the sink in production.
  if (config.EMAIL !== 'sink') throw new Error('No email provider adapter is configured');
  const sink = createEmailSink(config.EMAIL_SINK_DIR, log);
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
        sink.send({ to, subject: `Verify your email for ${config.BRAND_NAME}`, url }),
      sendPasswordReset: (to, url) =>
        sink.send({ to, subject: `Reset your ${config.BRAND_NAME} password`, url }),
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
  };

  await db.collection('session_state').createIndex({ sessionId: 1 }, { unique: true });
  log.info({ whatsappProvider: config.WHATSAPP_PROVIDER }, 'web runtime ready');
  return {
    config,
    log,
    conn,
    db,
    models,
    auth,
    authSecret,
    tokenKey,
    mailer: sink,
    ipHeaders,
    tenancy,
    contacts,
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

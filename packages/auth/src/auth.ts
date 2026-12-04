import { betterAuth } from 'better-auth';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { twoFactor } from 'better-auth/plugins/two-factor';
import type { Db, MongoClient } from 'mongodb';
import { lockoutKey, recordSuccess, refundAttempt, reserveAttempt } from './lockout';
import { hashPassword, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, verifyPassword } from './password';

export interface AuthMailer {
  /** Sends the verification link (AUTH-001). Dev/test: file sink, never real email. */
  sendVerification(to: string, url: string): Promise<void>;
  /** Sends the password reset link (AUTH-006). */
  sendPasswordReset(to: string, url: string): Promise<void>;
  /** Queues a security notice to the account owner (NOTIF-001: MFA changes). */
  securityNotice?(userId: string, kind: 'mfa_disabled' | 'backup_codes_regenerated'): Promise<void>;
}

export type AuthLogLevel = 'debug' | 'info' | 'warn' | 'error' | 'success';

export interface CreateAuthOptions {
  db: Db;
  client: MongoClient;
  /** ≥ 32 random characters from the secret store; never committed. */
  secret: string;
  /** Dedicated key for keyed hashes (lockout keys); ≥ 32 characters. */
  tokenKey: string;
  baseURL: string;
  brandName: string;
  mailer: AuthMailer;
  production: boolean;
  /**
   * Client IP derivation (5a F10). Only list headers your proxy sets and overwrites.
   * Without a trusted proxy, single-value headers only.
   */
  ipAddressHeaders?: string[];
  trustedProxies?: string[];
  /** Routes Better Auth logs into the redacting application logger (SEC-008). */
  log?: (level: AuthLogLevel, message: string) => void;
  /** Test hook for deterministic clocks / no real delays. */
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Identity configuration (ADR-004). Better Auth handles users, credentials, email
 * verification, password reset, database sessions and TOTP 2FA. Organizations,
 * memberships, roles and authorization stay in our own tenancy/authz modules.
 */
export function createAuth(opts: CreateAuthOptions) {
  const now = opts.now ?? (() => new Date());
  const sleep = opts.sleep ?? defaultSleep;

  const before = createAuthMiddleware(async (ctx) => {
    if (ctx.path === '/sign-in/email') {
      const email = (ctx.body as { email?: unknown } | undefined)?.email;
      if (typeof email !== 'string') return;
      const state = await reserveAttempt(opts.db, lockoutKey(opts.tokenKey, email), now());
      if (state.locked) {
        // Same response for existing and unknown accounts (AUTH-003).
        throw new APIError('TOO_MANY_REQUESTS', {
          message: 'Too many sign-in attempts. Please try again later.',
        });
      }
      if (state.delayMs > 0) await sleep(state.delayMs);
      return;
    }
    if (ctx.path.startsWith('/two-factor/verify')) {
      // 5i-S01: no "trusted device" cookies. Every sign-in proves the second factor, so a
      // two-factor session is always backed by a code from this sign-in (admins rely on this).
      return {
        context: { body: { ...(ctx.body as Record<string, unknown>), trustDevice: false } },
      };
    }
    if (ctx.path === '/change-password') {
      // AUTH-007 / 5a F11: every password change revokes the user's other sessions.
      return {
        context: { body: { ...(ctx.body as Record<string, unknown>), revokeOtherSessions: true } },
      };
    }
  });

  const after = createAuthMiddleware(async (ctx) => {
    if (ctx.path === '/two-factor/disable' || ctx.path === '/two-factor/generate-backup-codes') {
      const userId = ctx.context.session?.user.id;
      if (userId && !(ctx.context.returned instanceof APIError) && opts.mailer.securityNotice) {
        // 6a-S09: the change already happened; a failed notice is logged, never an error.
        try {
          await opts.mailer.securityNotice(
            userId,
            ctx.path === '/two-factor/disable' ? 'mfa_disabled' : 'backup_codes_regenerated',
          );
        } catch {
          opts.log?.('warn', 'security notice could not be queued');
        }
      }
      return;
    }
    if (ctx.path !== '/sign-in/email') return;
    const email = (ctx.body as { email?: unknown } | undefined)?.email;
    if (typeof email !== 'string') return;
    const key = lockoutKey(opts.tokenKey, email);
    const returned = ctx.context.returned;
    if (returned instanceof APIError) {
      // The attempt was counted before verification; refund it unless the credentials were wrong.
      if (returned.status !== 'UNAUTHORIZED') await refundAttempt(opts.db, key);
    } else {
      await recordSuccess(opts.db, key);
    }
  });

  return betterAuth({
    appName: opts.brandName,
    baseURL: opts.baseURL,
    secret: opts.secret,
    database: mongodbAdapter(opts.db, { client: opts.client }),
    telemetry: { enabled: false },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true, // AUTH-001
      minPasswordLength: PASSWORD_MIN_LENGTH, // AUTH-002
      maxPasswordLength: PASSWORD_MAX_LENGTH,
      password: { hash: hashPassword, verify: verifyPassword },
      autoSignIn: false,
      revokeSessionsOnPasswordReset: true, // AUTH-006
      resetPasswordTokenExpiresIn: 60 * 60, // AUTH-006: ≤ 60 min
      sendResetPassword: async ({ user, url }) => opts.mailer.sendPasswordReset(user.email, url),
    },
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: false,
      expiresIn: 24 * 60 * 60, // AUTH-001 default 24 h
      sendVerificationEmail: async ({ user, url }) => opts.mailer.sendVerification(user.email, url),
    },
    session: {
      // Sliding 12 h lifetime refreshed hourly = native idle timeout (AUTH-009, 5b R3); the 7-day
      // absolute cap is enforced by the web session guard and the /api/auth route.
      expiresIn: 12 * 60 * 60,
      updateAge: 60 * 60,
      // No cookie cache: every request reads the database session, so revocation is immediate (AUTH-007).
      cookieCache: { enabled: false },
    },
    rateLimit: {
      enabled: true,
      storage: 'database', // shared across instances
      window: 60,
      max: 100,
      customRules: {
        '/sign-in/email': { window: 60, max: 20 }, // AUTH-003 per-IP default
        '/sign-up/email': { window: 60, max: 10 },
        '/request-password-reset': { window: 60 * 60, max: 5 },
      },
    },
    advanced: {
      useSecureCookies: opts.production, // AUTH-008
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax' },
      ipAddress: {
        ipAddressHeaders: opts.ipAddressHeaders ?? ['x-forwarded-for'],
        ...(opts.trustedProxies && opts.trustedProxies.length > 0
          ? { trustedProxies: opts.trustedProxies }
          : {}),
      },
    },
    ...(opts.log
      ? {
          logger: {
            level: opts.production ? 'warn' : 'info',
            log: (level: AuthLogLevel, message: string) => opts.log!(level, message),
          },
        }
      : {}),
    hooks: { before, after },
    plugins: [
      twoFactor({
        issuer: opts.brandName,
        backupCodeOptions: { amount: 10 }, // AUTH-005
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;

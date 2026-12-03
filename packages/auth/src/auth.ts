import { betterAuth } from 'better-auth';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { twoFactor } from 'better-auth/plugins/two-factor';
import type { Db, MongoClient } from 'mongodb';
import { hashPassword, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, verifyPassword } from './password';

export interface AuthMailer {
  /** Sends the verification link (AUTH-001). Dev/test: log/file sink, never real email. */
  sendVerification(to: string, url: string): Promise<void>;
  /** Sends the password reset link (AUTH-006). */
  sendPasswordReset(to: string, url: string): Promise<void>;
}

export interface CreateAuthOptions {
  db: Db;
  client: MongoClient;
  /** ≥ 32 random characters from the secret store; never committed. */
  secret: string;
  baseURL: string;
  brandName: string;
  mailer: AuthMailer;
  production: boolean;
}

/**
 * Identity configuration (ADR-004). Better Auth handles users, credentials, email
 * verification, password reset, database sessions and TOTP 2FA. Organizations,
 * memberships, roles and authorization stay in our own tenancy/authz modules.
 */
export function createAuth(opts: CreateAuthOptions) {
  return betterAuth({
    appName: opts.brandName,
    baseURL: opts.baseURL,
    secret: opts.secret,
    database: mongodbAdapter(opts.db, { client: opts.client }),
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
      // Tenant default absolute lifetime 7 d (AUTH-009); idle timeout enforced by our session guard.
      expiresIn: 7 * 24 * 60 * 60,
      updateAge: 60 * 60,
      // No cookie cache: every request reads the database session, so revocation is immediate (AUTH-007).
      cookieCache: { enabled: false },
      freshAge: 5 * 60, // re-auth window for sensitive actions (AUTH-010)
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
    },
    plugins: [
      twoFactor({
        issuer: opts.brandName,
        backupCodeOptions: { amount: 10 }, // AUTH-005
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;

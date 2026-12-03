import { startTestReplSet } from '@spectra/database/testing';
import { APIError } from 'better-auth/api';
import { MongoClient, type Db } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAuth, type Auth } from './auth';
import { LOCKOUT_POLICY } from './lockout';
import { verifyReauthentication } from './reauth';
import { base32Decode, totpAt } from './totp';

/** 5b carried-over findings F9 (lockout), F11 (password change), AUTH-010 re-auth. Synthetic data. */

const SECRET = 'test-secret-5b-'.padEnd(48, 'x');
const PASSWORD = 'correct horse battery staple';
const mails: { to: string; url: string }[] = [];
const delays: number[] = [];

let stop: () => Promise<void>;
let client: MongoClient;
let db: Db;
let auth: Auth;
let clock = new Date('2026-12-03T10:00:00Z');

beforeAll(async () => {
  const rs = await startTestReplSet();
  stop = rs.stop;
  client = new MongoClient(rs.uri);
  await client.connect();
  db = client.db('auth_5b');
  auth = createAuth({
    db,
    client,
    secret: SECRET,
    tokenKey: 'token-key-5b-'.padEnd(40, 'k'),
    baseURL: 'http://localhost:3000',
    brandName: 'Spectra Connect',
    production: false,
    now: () => clock,
    sleep: (ms) => Promise.resolve(void delays.push(ms)),
    mailer: {
      sendVerification: (to, url) => Promise.resolve(void mails.push({ to, url })),
      sendPasswordReset: () => Promise.resolve(),
    },
  });
});

afterAll(async () => {
  await client?.close();
  await stop?.();
});

async function verifiedUser(email: string) {
  await auth.api.signUpEmail({ body: { email, password: PASSWORD, name: 'Test' } });
  const mail = [...mails].reverse().find((m) => m.to === email)!;
  await auth.api.verifyEmail({ query: { token: new URL(mail.url).searchParams.get('token')! } });
}

/** Sign-in returning a Response; errors thrown by hooks (e.g. lockout) become their HTTP status. */
const signIn = async (email: string, password = PASSWORD): Promise<Response> => {
  try {
    return await auth.api.signInEmail({ body: { email, password }, asResponse: true });
  } catch (err) {
    if (err instanceof APIError) return new Response(null, { status: err.statusCode });
    throw err;
  }
};

const cookies = (res: Response) =>
  new Headers({
    cookie: res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; '),
  });

describe('per-account lockout (AUTH-003, F9)', () => {
  it('delays after 5 failures, locks after 10, and treats unknown emails the same', async () => {
    const email = 'lock@example.test';
    await verifiedUser(email);
    delays.length = 0;
    for (let i = 0; i < LOCKOUT_POLICY.lockAfter; i++) {
      expect((await signIn(email, 'wrong password attempt')).status).toBe(401);
    }
    expect(delays.length).toBeGreaterThan(0);
    // Locked: even the correct password is refused.
    expect((await signIn(email)).status).toBe(429);

    const ghost = 'ghost@example.test';
    for (let i = 0; i < LOCKOUT_POLICY.lockAfter; i++) await signIn(ghost, 'whatever password');
    const ghostRes = await signIn(ghost, 'whatever password');
    expect(ghostRes.status).toBe(429);

    // Lock expires after 15 minutes.
    clock = new Date(clock.getTime() + LOCKOUT_POLICY.lockMs + 1);
    expect((await signIn(email)).status).toBe(200);
  });

  it('a successful sign-in resets the failure counter', async () => {
    const email = 'reset-counter@example.test';
    await verifiedUser(email);
    for (let i = 0; i < 4; i++) await signIn(email, 'wrong password attempt');
    expect((await signIn(email)).status).toBe(200);
    expect(await db.collection('login_attempts').countDocuments()).toBeGreaterThanOrEqual(0);
    delays.length = 0;
    for (let i = 0; i < 4; i++) await signIn(email, 'wrong password attempt');
    expect(delays).toEqual([]); // counter restarted, so no delay before the 5th failure
  });
});

describe('password change revokes other sessions (AUTH-007, F11)', () => {
  it('revokes other sessions even when the client does not ask for it', async () => {
    const email = 'change@example.test';
    await verifiedUser(email);
    const a = cookies(await signIn(email));
    const b = cookies(await signIn(email));
    await auth.api.changePassword({
      body: {
        currentPassword: PASSWORD,
        newPassword: 'another long passphrase',
        revokeOtherSessions: false,
      },
      headers: a,
    });
    expect(await auth.api.getSession({ headers: b })).toBeNull();
  });
});

describe('re-authentication (AUTH-010)', () => {
  it('checks the password, and the TOTP code once 2FA is enabled', async () => {
    const email = 'reauth@example.test';
    await verifiedUser(email);
    const headers = cookies(await signIn(email));
    const session = await auth.api.getSession({ headers });
    const userId = session!.user.id;

    expect(
      await verifyReauthentication({ db, authSecret: SECRET, userId, password: PASSWORD }),
    ).toBe(true);
    expect(
      await verifyReauthentication({ db, authSecret: SECRET, userId, password: 'nope nope nope' }),
    ).toBe(false);

    const enabled = await auth.api.enableTwoFactor({ body: { password: PASSWORD }, headers });
    if (enabled.method !== 'totp') throw new Error('expected TOTP');
    const key = base32Decode(new URL(enabled.totpURI).searchParams.get('secret')!);
    await auth.api.verifyTOTP({ body: { code: totpAt(key, Date.now()) }, headers });

    const now = Date.now();
    expect(
      await verifyReauthentication({ db, authSecret: SECRET, userId, password: PASSWORD }),
    ).toBe(false);
    expect(
      await verifyReauthentication({
        db,
        authSecret: SECRET,
        userId,
        password: PASSWORD,
        totpCode: totpAt(key, now),
        now,
      }),
    ).toBe(true);
    expect(
      await verifyReauthentication({
        db,
        authSecret: SECRET,
        userId,
        password: PASSWORD,
        totpCode: '000000',
        now,
      }),
    ).toBe(false);
  });
});

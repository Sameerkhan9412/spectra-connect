import { createHmac } from 'node:crypto';
import { startTestReplSet, testDbName } from '@spectra/database/testing';
import { MongoClient, ObjectId, type Db } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAuth, type Auth } from './auth';

/** ADR-004 spike: proves the Better Auth configuration meets AUTH-001…007 basics. Synthetic data only. */

const PASSWORD = 'correct horse battery staple';
const outbox: { kind: 'verify' | 'reset'; to: string; url: string }[] = [];

let stop: () => Promise<void>;
let client: MongoClient;
let db: Db;
let auth: Auth;

beforeAll(async () => {
  const rs = await startTestReplSet();
  stop = rs.stop;
  client = new MongoClient(rs.uri);
  await client.connect();
  db = client.db(testDbName('auth_spike'));
  auth = createAuth({
    db,
    client,
    secret: 'test-secret-'.padEnd(48, 'x'),
    tokenKey: 'test-token-key-'.padEnd(40, 'k'),
    sleep: () => Promise.resolve(),
    baseURL: 'http://localhost:3000',
    brandName: 'Spectra Connect',
    production: false,
    mailer: {
      sendVerification: (to, url) => Promise.resolve(void outbox.push({ kind: 'verify', to, url })),
      sendPasswordReset: (to, url) => Promise.resolve(void outbox.push({ kind: 'reset', to, url })),
    },
  });
});

afterAll(async () => {
  await client?.close();
  await stop?.();
});

const tokenFrom = (url: string) => new URL(url).searchParams.get('token') ?? '';
const lastMail = (kind: 'verify' | 'reset', to: string) =>
  [...outbox].reverse().find((m) => m.kind === kind && m.to === to);

async function signUp(email: string) {
  await auth.api.signUpEmail({ body: { email, password: PASSWORD, name: 'Test User' } });
}

async function verify(email: string) {
  const mail = lastMail('verify', email);
  expect(mail).toBeDefined();
  await auth.api.verifyEmail({ query: { token: tokenFrom(mail!.url) } });
}

async function signIn(email: string, password = PASSWORD): Promise<Response> {
  return auth.api.signInEmail({ body: { email, password }, asResponse: true });
}

function cookieHeader(res: Response): Headers {
  const cookies = res.headers.getSetCookie().map((c) => c.split(';')[0]);
  return new Headers({ cookie: cookies.join('; ') });
}

/** RFC 6238 TOTP (SHA-1, 30 s, 6 digits), computed independently of the library. */
function totp(base32Secret: string, now = Date.now()): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of base32Secret.replace(/=+$/, '').toUpperCase()) {
    bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  }
  const bytes = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / 30)));
  const h = createHmac('sha1', bytes).update(counter).digest();
  const offset = h[h.length - 1]! & 0xf;
  const code = (h.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return code.toString().padStart(6, '0');
}

describe('ADR-004 Better Auth spike', () => {
  it('stores passwords only as argon2id hashes (AUTH-002)', async () => {
    await signUp('hash@example.test');
    const account = await db.collection('account').findOne({ providerId: 'credential' });
    expect(String(account?.password)).toMatch(/^\$argon2id\$/);
    expect(JSON.stringify(account)).not.toContain(PASSWORD);
  });

  it('rejects passwords shorter than 12 characters (AUTH-002)', async () => {
    await expect(
      auth.api.signUpEmail({
        body: { email: 'short@example.test', password: 'short-pw', name: 'x' },
      }),
    ).rejects.toThrow();
  });

  it('blocks sign-in until the email is verified, then creates a DB session (AUTH-001)', async () => {
    const email = 'verify@example.test';
    await signUp(email);
    const before = await signIn(email);
    expect(before.status).toBe(403);
    await verify(email);
    const after = await signIn(email);
    expect(after.status).toBe(200);
    const session = await auth.api.getSession({ headers: cookieHeader(after) });
    expect(session?.user.email).toBe(email);
    // The adapter stores ids as ObjectId.
    const userId = new ObjectId(session?.user.id);
    expect(await db.collection('session').countDocuments({ userId })).toBe(1);
  });

  it('gives the same error for an unknown email and a wrong password (AUTH-003)', async () => {
    const email = 'enum@example.test';
    await signUp(email);
    await verify(email);
    const wrong = await signIn(email, 'definitely-not-the-password');
    const unknown = await signIn('nobody@example.test', 'definitely-not-the-password');
    expect(wrong.status).toBe(unknown.status);
    expect(await wrong.json()).toEqual(await unknown.json());
  });

  it('revokes sessions immediately because there is no cookie cache (AUTH-007)', async () => {
    const email = 'revoke@example.test';
    await signUp(email);
    await verify(email);
    const headers = cookieHeader(await signIn(email));
    expect(await auth.api.getSession({ headers })).not.toBeNull();
    await auth.api.revokeSessions({ headers });
    expect(await auth.api.getSession({ headers })).toBeNull();
  });

  it('password reset revokes all existing sessions (AUTH-006)', async () => {
    const email = 'reset@example.test';
    await signUp(email);
    await verify(email);
    const headers = cookieHeader(await signIn(email));
    await auth.api.requestPasswordReset({ body: { email, redirectTo: '/reset-password' } });
    const mail = lastMail('reset', email);
    expect(mail).toBeDefined();
    const token = new URL(mail!.url).pathname.split('/').pop() ?? tokenFrom(mail!.url);
    await auth.api.resetPassword({ body: { newPassword: 'a brand new long passphrase', token } });
    expect(await auth.api.getSession({ headers })).toBeNull();
    expect((await signIn(email, 'a brand new long passphrase')).status).toBe(200);
  });

  it('enables TOTP 2FA with 10 backup codes and then requires a second factor (AUTH-004/005)', async () => {
    const email = 'mfa@example.test';
    await signUp(email);
    await verify(email);
    const headers = cookieHeader(await signIn(email));

    const enabled = await auth.api.enableTwoFactor({ body: { password: PASSWORD }, headers });
    if (enabled.method !== 'totp') throw new Error('expected TOTP enrolment');
    expect(enabled.backupCodes).toHaveLength(10);
    const secret = new URL(enabled.totpURI).searchParams.get('secret') ?? '';
    expect(secret.length).toBeGreaterThan(0);

    await auth.api.verifyTOTP({ body: { code: totp(secret) }, headers });

    // A fresh password sign-in no longer yields a full session; it asks for the second factor.
    const second = await signIn(email);
    const body = (await second.json()) as { twoFactorRedirect?: boolean };
    expect(body.twoFactorRedirect).toBe(true);
    expect(await auth.api.getSession({ headers: cookieHeader(second) })).toBeNull();
  });
});

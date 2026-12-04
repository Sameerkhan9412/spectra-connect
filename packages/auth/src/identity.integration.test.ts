import { startTestReplSet, testDbName } from '@spectra/database/testing';
import { MongoClient, ObjectId, type Db } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createIdentityAdmin, markMfaReenrolled, mfaReenrolmentRequired } from './identity';

/** 6a AUTH-012: the identity-store part of owner two-factor recovery. Synthetic data. */

let stop: () => Promise<void>;
let client: MongoClient;
let db: Db;

beforeAll(async () => {
  const rs = await startTestReplSet();
  stop = rs.stop;
  client = new MongoClient(rs.uri);
  await client.connect();
  db = client.db(testDbName('auth_6a'));
});

afterAll(async () => {
  await client?.close();
  await stop?.();
});

async function seed(email: string) {
  const _id = new ObjectId();
  await db
    .collection('user')
    .insertOne({ _id, email, emailVerified: true, twoFactorEnabled: true });
  await db
    .collection('twoFactor')
    .insertOne({ userId: _id, secret: 'enc-secret', backupCodes: 'enc-codes' });
  await db.collection('session').insertMany([
    { userId: _id, token: 't1' },
    { userId: _id, token: 't2' },
  ]);
  await db.collection('session_state').insertOne({ sessionId: 's1', userId: _id.toString() });
  await db.collection('verification').insertMany([
    { identifier: 'reset-password:abc', value: _id.toString() },
    { identifier: 'email-verification:xyz', value: _id.toString() },
  ]);
  return _id;
}

describe('identity admin (AUTH-012)', () => {
  it('finds users by email without exposing secrets', async () => {
    const id = await seed('owner1@example.test');
    const ida = createIdentityAdmin(db);
    const u = await ida.findUserByEmail(' Owner1@Example.test ');
    expect(u).toEqual({ userId: id.toString(), emailVerified: true, mfaEnabled: true });
    expect(await ida.emailOf(id.toString())).toBe('owner1@example.test');
    expect(await ida.emailOf('not-an-id')).toBeNull();
  });

  it('reset removes the secret and backup codes, sessions and reset links; requires re-enrolment; idempotent per recovery', async () => {
    const id = await seed('owner2@example.test');
    const uid = id.toString();
    const ida = createIdentityAdmin(db);
    expect(await mfaReenrolmentRequired(db, uid)).toBe(false);
    await ida.resetMfaForRecovery(uid, 'r1');
    expect(await db.collection('twoFactor').countDocuments({ userId: id })).toBe(0);
    expect((await db.collection('user').findOne({ _id: id }))!.twoFactorEnabled).toBe(false);
    expect(await db.collection('session').countDocuments({ userId: id })).toBe(0);
    expect(await db.collection('session_state').countDocuments({ userId: uid })).toBe(0);
    expect(
      await db
        .collection('verification')
        .countDocuments({ identifier: 'reset-password:abc', value: uid }),
    ).toBe(0);
    // Unrelated verification records stay.
    expect(
      await db
        .collection('verification')
        .countDocuments({ identifier: 'email-verification:xyz', value: uid }),
    ).toBe(1);
    expect(await mfaReenrolmentRequired(db, uid)).toBe(true);

    // The owner enrols again; a retried job for the same recovery must not undo it.
    await db.collection('twoFactor').insertOne({ userId: id, secret: 'new', backupCodes: 'new' });
    await db.collection('user').updateOne({ _id: id }, { $set: { twoFactorEnabled: true } });
    await markMfaReenrolled(db, uid);
    await ida.resetMfaForRecovery(uid, 'r1');
    expect(await db.collection('twoFactor').countDocuments({ userId: id })).toBe(1);
    expect(await mfaReenrolmentRequired(db, uid)).toBe(false);

    // A later, separate recovery applies again.
    await ida.resetMfaForRecovery(uid, 'r2');
    expect(await db.collection('twoFactor').countDocuments({ userId: id })).toBe(0);
    expect(await mfaReenrolmentRequired(db, uid)).toBe(true);
  });
});

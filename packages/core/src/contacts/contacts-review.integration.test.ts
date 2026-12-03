/** Regression tests for the independent 5c review (C5c-01…12). Synthetic data only. */
import { createDbConnection } from '@spectra/database';
import { startTestReplSet } from '@spectra/database/testing';
import type { AppError } from '@spectra/shared-types';
import { Types, type Connection } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../authz/roles';
import { runWithContext, type RequestContext } from '../context';
import { registerCoreModels, type CoreModels } from '../models';
import { onCrossTenantAccess } from '../tenant-guard';
import {
  acceptInvitation,
  createOrganization,
  inviteMember,
  resolveTenant,
  type TenancyDeps,
} from '../tenancy/service';
import { registerContactModels, type ContactModels } from './models';
import {
  commitImport,
  createContact,
  eraseContact,
  getContact,
  previewImport,
  recordOptIn,
  recordOptOut,
  type ContactsDeps,
} from './service';

let stop: () => Promise<void>;
let conn: Connection;
let core: CoreModels;
let contacts: ContactModels;
let tenancy: TenancyDeps;
let deps: ContactsDeps;

beforeAll(async () => {
  const rs = await startTestReplSet();
  stop = rs.stop;
  conn = await createDbConnection(rs.uri, { autoIndex: true });
  core = registerCoreModels(conn);
  contacts = registerContactModels(conn);
  await conn.syncIndexes();
  const tokenKey = 'review-5c-token-key-'.padEnd(40, 'k');
  tenancy = {
    conn,
    models: core,
    now: () => new Date(),
    tokenKey,
    onAccessReduced: () => Promise.resolve(),
  };
  deps = { conn, core, contacts, now: () => new Date(), tokenKey, contactQuota: 50 };
  onCrossTenantAccess(() => undefined);
});

afterAll(async () => {
  await conn?.close();
  await stop?.();
});

beforeEach(async () => {
  for (const c of Object.values(conn.collections)) await c.deleteMany({});
});

const ctxFor = (userId: string, tenant?: RequestContext['tenant']): RequestContext => ({
  actor: {
    kind: 'user',
    userId,
    sessionId: `s-${userId}`,
    emailVerified: true,
    mfaVerified: true,
    reauthAt: new Date(),
  },
  ...(tenant ? { tenant } : {}),
  correlationId: 't',
});

async function as<T>(userId: string, orgId: Types.ObjectId, fn: () => Promise<T>): Promise<T> {
  const r = await resolveTenant(tenancy, userId, orgId.toString(), 't');
  if (!r) throw new Error(`no membership for ${userId}`);
  return runWithContext(ctxFor(userId, r.tenant), fn);
}

async function newOrg(owner: string) {
  const { organizationId } = await runWithContext(ctxFor(owner), () =>
    createOrganization(tenancy, { name: `Org ${owner}`, contactEmail: `${owner}@example.test` }),
  );
  return organizationId;
}

async function addMember(orgId: Types.ObjectId, owner: string, userId: string, role: Role) {
  const { token } = await as(owner, orgId, () =>
    inviteMember(tenancy, { email: `${userId}@example.test`, role }),
  );
  await acceptInvitation(tenancy, {
    token,
    userId,
    email: `${userId}@example.test`,
    emailVerified: true,
    correlationId: 't',
  });
}

const code = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: AppError) => e.code ?? e.name,
  );
const csv = (n: number, start = 0) =>
  [
    'Mobile',
    ...Array.from({ length: n }, (_, i) => `90000${String(start + i).padStart(5, '0')}`),
  ].join('\n');
const declared = {
  scopes: ['utility'],
  source: 'form',
  date: '2026-11-15',
  evidenceNote: 'Checkout v3',
};

describe('C5c-01: imported contacts never show opted-in without a consent record', () => {
  it('every opted-in imported contact has matching consent records', async () => {
    const org = await newOrg('o1');
    const big = { ...deps, contactQuota: 1000 }; // 250 rows span three transaction batches
    const p = await as('o1', org, () =>
      previewImport(big, { fileName: 'a.csv', csv: csv(250), consent: declared }),
    );
    const res = await as('o1', org, () =>
      commitImport(big, { jobId: p.jobId, duplicatePolicy: 'skip' }),
    );
    expect(res.imported).toBe(250);
    const optedIn = await as('o1', org, () =>
      contacts.Contact.countDocuments({
        organizationId: org,
        'consent.utility': 'opted_in',
      }).exec(),
    );
    const records = await as('o1', org, () =>
      contacts.ConsentRecord.countDocuments({
        organizationId: org,
        scope: 'utility',
        status: 'opted_in',
      }).exec(),
    );
    expect(optedIn).toBe(250);
    expect(records).toBe(250);
    const rec = await as('o1', org, () =>
      contacts.ConsentRecord.findOne({ organizationId: org }).lean().exec(),
    );
    expect(rec?.at.toISOString().slice(0, 10)).toBe('2026-11-15');
    expect(rec?.recordedAt).toBeInstanceOf(Date);
  });
});

describe('C5c-02/09: support agents and re-opt-in of opted-out numbers', () => {
  it('support agents get 404 for contacts they cannot see; only owners/admins re-opt-in an opted-out number', async () => {
    const org = await newOrg('o1');
    await addMember(org, 'o1', 'sup', 'support_agent');
    await addMember(org, 'o1', 'mkt', 'marketer');
    const { contactId } = await as('o1', org, () =>
      createContact(deps, { phone: '+919876543210' }),
    );
    expect(await code(as('sup', org, () => getContact(deps, contactId)))).toBe('NOT_FOUND');
    expect(
      await code(
        as('sup', org, () =>
          recordOptIn(deps, {
            contactId,
            data: { scopes: ['marketing'], source: 'manual', evidenceNote: 'said yes' },
          }),
        ),
      ),
    ).toBe('NOT_FOUND');

    await as('o1', org, () => recordOptOut(deps, { contactId }));
    expect(
      await code(
        as('mkt', org, () =>
          recordOptIn(deps, {
            contactId,
            data: { scopes: ['marketing'], source: 'manual', evidenceNote: 'said yes' },
          }),
        ),
      ),
    ).toBe('FORBIDDEN');
    await as('o1', org, () =>
      recordOptIn(deps, {
        contactId,
        data: {
          scopes: ['utility'],
          source: 'manual',
          evidenceNote: 'Customer asked by phone to resume order updates',
        },
      }),
    );
    expect((await as('o1', org, () => getContact(deps, contactId))).consent.utility).toBe(
      'opted_in',
    );
  });
});

describe('C5c-03: import consent declaration', () => {
  it('rejects forged sources, missing dates, future dates and manual without evidence', async () => {
    const org = await newOrg('o1');
    const bad = [
      { ...declared, source: 'inbound' },
      { ...declared, source: 'api' },
      { scopes: ['utility'], source: 'form' },
      { ...declared, date: '2999-01-01' },
      { scopes: ['utility'], source: 'manual', date: '2026-11-15' },
    ];
    for (const consent of bad) {
      expect(
        await code(
          as('o1', org, () => previewImport(deps, { fileName: 'a.csv', csv: csv(2), consent })),
        ),
      ).toBe('VALIDATION_FAILED');
    }
  });
});

describe('C5c-04: quota cannot be exceeded by concurrency', () => {
  it('concurrent creates and concurrent import commits stay within the quota', async () => {
    const org = await newOrg('o1');
    const small = { ...deps, contactQuota: 5 };
    await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        as('o1', org, () =>
          createContact(small, { phone: `+9191000000${String(i).padStart(2, '0')}` }),
        ),
      ),
    );
    expect(
      await as('o1', org, () => contacts.Contact.countDocuments({ organizationId: org }).exec()),
    ).toBe(5);

    const org2 = await newOrg('o2');
    const q = { ...deps, contactQuota: 150 };
    const p1 = await as('o2', org2, () =>
      previewImport(q, { fileName: 'a.csv', csv: csv(100, 0) }),
    );
    const p2 = await as('o2', org2, () =>
      previewImport(q, { fileName: 'b.csv', csv: csv(100, 500) }),
    );
    await Promise.allSettled([
      as('o2', org2, () => commitImport(q, { jobId: p1.jobId, duplicatePolicy: 'skip' })),
      as('o2', org2, () => commitImport(q, { jobId: p2.jobId, duplicatePolicy: 'skip' })),
    ]);
    expect(
      await as('o2', org2, () => contacts.Contact.countDocuments({ organizationId: org2 }).exec()),
    ).toBeLessThanOrEqual(150);
  });
});

describe('C5c-05/07/10/12: retention, limits, erasure of notes, append-only deletes', () => {
  it('previews expire in an hour; erasure removes notes and pending rows; consents cannot be deleted', async () => {
    const org = await newOrg('o1');
    const p = await as('o1', org, () =>
      previewImport(deps, { fileName: 'a.csv', csv: '﻿Mobile\n9876543210\n9123456789' }),
    );
    const job = await as('o1', org, () =>
      contacts.ImportJob.findOne({ organizationId: org, _id: new Types.ObjectId(p.jobId) })
        .lean()
        .exec(),
    );
    expect(job!.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000);

    const { contactId } = await as('o1', org, () =>
      createContact(deps, { phone: '+919876543210' }),
    );
    await as('o1', org, () =>
      recordOptIn(deps, {
        contactId,
        data: {
          scopes: ['utility'],
          source: 'manual',
          evidenceNote: 'Asha Verma, flat 12, said yes',
        },
      }),
    );
    await as('o1', org, () => eraseContact(deps, { contactId }));
    const notes = await as('o1', org, () =>
      contacts.ConsentRecord.find({ organizationId: org, contactId: new Types.ObjectId(contactId) })
        .lean()
        .exec(),
    );
    expect(notes.length).toBeGreaterThan(0);
    expect(notes.every((n) => n.evidenceNote === undefined)).toBe(true);
    const pending = await as('o1', org, () =>
      contacts.ImportJob.findOne({ organizationId: org, _id: new Types.ObjectId(p.jobId) })
        .lean()
        .exec(),
    );
    expect(pending!.rows!.map((r) => r.phoneE164)).toEqual(['+919123456789']);

    await expect(
      as('o1', org, () => contacts.ConsentRecord.deleteMany({ organizationId: org }).exec()),
    ).rejects.toThrow(/append-only/);
    await expect(
      as('o1', org, () =>
        contacts.ConsentRecord.updateMany(
          { organizationId: org },
          { $unset: { evidenceNote: '' } },
        ).exec(),
      ),
    ).rejects.toThrow(/append-only/); // only the erasure path may remove notes

    const tooWide = ['x', ...Array.from({ length: 201 }, (_, i) => `c${i}`)].join(',');
    expect(
      await code(
        as('o1', org, () => previewImport(deps, { fileName: 'w.csv', csv: `${tooWide}\n1` })),
      ),
    ).toBe('VALIDATION_FAILED');
  });
});

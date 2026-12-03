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
  addContactsToGroup,
  commitImport,
  createContact,
  createCustomField,
  createGroup,
  eraseContact,
  exportContactsCsv,
  getContact,
  listContacts,
  previewImport,
  previewSegment,
  recordOptIn,
  recordOptOut,
  updateContact,
  type ContactsDeps,
} from './service';

/** 5c: contacts, consent and import (CRM-001…016). Synthetic data only. */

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
  const tokenKey = 'contacts-token-key-'.padEnd(40, 'k');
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

describe('contact CRUD (CRM-001/002/014)', () => {
  it('normalises Indian numbers to E.164 and rejects invalid ones', async () => {
    const org = await newOrg('o1');
    const { contactId } = await as('o1', org, () =>
      createContact(deps, { phone: '098765 43210', name: 'Asha' }),
    );
    const c = await as('o1', org, () => getContact(deps, contactId));
    expect(c.phone).toBe('+919876543210');
    expect(c.consent).toEqual({
      marketing: 'unknown',
      utility: 'unknown',
      authentication: 'unknown',
    });
    expect(await code(as('o1', org, () => createContact(deps, { phone: '12345' })))).toBe(
      'VALIDATION_FAILED',
    );
  });

  it('reports duplicates with the existing id, and concurrent creates yield one contact', async () => {
    const org = await newOrg('o1');
    const first = await as('o1', org, () => createContact(deps, { phone: '+91 98765 43210' }));
    const dup = await as('o1', org, () => createContact(deps, { phone: '9876543210' })).catch(
      (e: AppError) => e,
    );
    expect((dup as AppError).code).toBe('CONFLICT');
    expect((dup as AppError).details?.existingId).toBe(first.contactId);

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        as('o1', org, () => createContact(deps, { phone: '+91 91234 56789' })),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('enforces the contact quota', async () => {
    const org = await newOrg('o1');
    const small = { ...deps, contactQuota: 2 };
    await as('o1', org, () => createContact(small, { phone: '+919000000001' }));
    await as('o1', org, () => createContact(small, { phone: '+919000000002' }));
    expect(await code(as('o1', org, () => createContact(small, { phone: '+919000000003' })))).toBe(
      'CONFLICT',
    );
  });

  it('searches by phone prefix and name, with cursor pagination', async () => {
    const org = await newOrg('o1');
    for (let i = 0; i < 5; i++)
      await as('o1', org, () =>
        createContact(deps, { phone: `+91900000001${i}`, name: `Name ${i}` }),
      );
    await as('o1', org, () => createContact(deps, { phone: '+919811111111', name: 'Zara' }));
    const byName = await as('o1', org, () => listContacts(deps, { q: 'zar' }));
    expect(byName.items.map((c) => c.name)).toEqual(['Zara']);
    const byPhone = await as('o1', org, () => listContacts(deps, { q: '98111' }));
    expect(byPhone.items).toHaveLength(1);
    const page1 = await as('o1', org, () => listContacts(deps, { limit: 4 }));
    const page2 = await as('o1', org, () =>
      listContacts(deps, { limit: 4, cursor: page1.nextCursor! }),
    );
    expect(page1.items).toHaveLength(4);
    expect(page2.items).toHaveLength(2);
    expect(page2.nextCursor).toBeNull();
  });
});

describe('consent, opt-out and erasure (CRM-008…013)', () => {
  it('opt-out sets every scope and suppresses the number even after erasure and re-creation', async () => {
    const org = await newOrg('o1');
    const { contactId } = await as('o1', org, () =>
      createContact(deps, { phone: '+919876543210', name: 'Asha', email: 'asha@example.test' }),
    );
    await as('o1', org, () =>
      recordOptIn(deps, {
        contactId,
        data: {
          scopes: ['marketing', 'utility'],
          source: 'manual',
          evidenceNote: 'Signed form at store',
        },
      }),
    );
    expect((await as('o1', org, () => getContact(deps, contactId))).consent.marketing).toBe(
      'opted_in',
    );

    await as('o1', org, () => recordOptOut(deps, { contactId, note: 'Replied STOP' }));
    const after = await as('o1', org, () => getContact(deps, contactId));
    expect(after.consent).toEqual({
      marketing: 'opted_out',
      utility: 'opted_out',
      authentication: 'opted_out',
    });
    expect(after.history.filter((h) => h.status === 'opted_out')).toHaveLength(3);

    await as('o1', org, () => eraseContact(deps, { contactId }));
    expect(await code(as('o1', org, () => getContact(deps, contactId)))).toBe('NOT_FOUND');
    const raw = await as('o1', org, () =>
      contacts.Contact.findOne({ organizationId: org, _id: new Types.ObjectId(contactId) })
        .lean()
        .exec(),
    );
    expect(raw?.name).toBeUndefined();
    expect(raw?.email).toBeUndefined();
    expect(raw?.phoneE164).toBeUndefined();

    // Re-creating the same number keeps it suppressed (opt-out survives deletion, CRM-010).
    const again = await as('o1', org, () => createContact(deps, { phone: '+919876543210' }));
    expect(again.suppressed).toBe(true);
    // A new documented opt-in lifts the suppression (CRM-009 re-opt-in).
    await as('o1', org, () =>
      recordOptIn(deps, {
        contactId: again.contactId,
        data: {
          scopes: ['utility'],
          source: 'manual',
          evidenceNote: 'Asked to resume updates by phone',
        },
      }),
    );
    const third = await as('o1', org, () => getContact(deps, again.contactId));
    expect(third.consent.utility).toBe('opted_in');
    expect(
      await as('o1', org, () =>
        contacts.Suppression.countDocuments({ organizationId: org }).exec(),
      ),
    ).toBe(0);
  });

  it('manual opt-in requires evidence; consent records are append-only', async () => {
    const org = await newOrg('o1');
    const { contactId } = await as('o1', org, () =>
      createContact(deps, { phone: '+919876543210' }),
    );
    expect(
      await code(
        as('o1', org, () =>
          recordOptIn(deps, { contactId, data: { scopes: ['marketing'], source: 'manual' } }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
    await expect(
      as('o1', org, () =>
        contacts.ConsentRecord.updateMany(
          { organizationId: org },
          { $set: { status: 'opted_in' } },
        ).exec(),
      ),
    ).rejects.toThrow(/append-only/);
  });
});

describe('roles and tenant isolation (PERMISSION_MATRIX, TEN-007)', () => {
  it('support agents cannot create or import; developers cannot view; other tenants get 404', async () => {
    const org = await newOrg('o1');
    await addMember(org, 'o1', 'sup', 'support_agent');
    await addMember(org, 'o1', 'dev', 'developer');
    const { contactId } = await as('o1', org, () =>
      createContact(deps, { phone: '+919876543210' }),
    );
    expect(await code(as('sup', org, () => createContact(deps, { phone: '+919876543211' })))).toBe(
      'FORBIDDEN',
    );
    expect(
      await code(
        as('sup', org, () => previewImport(deps, { fileName: 'a.csv', csv: 'phone\n9876543212' })),
      ),
    ).toBe('FORBIDDEN');
    expect(await code(as('dev', org, () => listContacts(deps, {})))).toBe('FORBIDDEN');
    // Support agents can always record an opt-out (customer-facing safety).
    await as('sup', org, () => recordOptOut(deps, { contactId }));

    const other = await newOrg('o2');
    expect(await code(as('o2', other, () => getContact(deps, contactId)))).toBe('NOT_FOUND');
    expect(
      await code(as('o2', other, () => updateContact(deps, { contactId, data: { name: 'x' } }))),
    ).toBe('NOT_FOUND');
    expect(await code(as('o2', other, () => eraseContact(deps, { contactId })))).toBe('NOT_FOUND');
  });
});

describe('import (CRM-003/005/014, FS-22)', () => {
  const csv = [
    '﻿Name,Mobile,Email,Tags',
    'Asha,98765 43210,asha@example.test,vip;mumbai',
    'Bad,12,,',
    'Asha again,+91 98765 43210,,',
    'Ravi,9123456789,not-an-email,',
    'Existing,9000000001,,',
    '"=HYPERLINK(""x"")",9000000002,,',
  ].join('\n');

  it('previews counts, then commits with the declared consent and skips existing contacts', async () => {
    const org = await newOrg('o1');
    await as('o1', org, () =>
      createContact(deps, { phone: '+919000000001', name: 'Already here' }),
    );
    const preview = await as('o1', org, () =>
      previewImport(deps, {
        fileName: 'contacts.csv',
        csv,
        consent: {
          scopes: ['utility'],
          source: 'form',
          date: '2026-11-15',
          evidenceNote: 'Checkout checkbox v3',
        },
      }),
    );
    expect(preview.mapping.phone).toBe('Mobile');
    expect(preview.counts).toMatchObject({
      total: 6,
      valid: 4,
      invalid: 1,
      duplicateInFile: 1,
      existing: 1,
    });
    expect(preview.overQuota).toBe(false);

    const result = await as('o1', org, () =>
      commitImport(deps, { jobId: preview.jobId, duplicatePolicy: 'skip' }),
    );
    expect(result).toMatchObject({ imported: 3, skipped: 1 });
    const list = await as('o1', org, () =>
      listContacts(deps, { consentScope: 'utility', consentStatus: 'opted_in' }),
    );
    expect(list.items).toHaveLength(3);
    // The job no longer holds row data, and cannot be committed twice.
    const job = await as('o1', org, () =>
      contacts.ImportJob.findOne({ organizationId: org, _id: new Types.ObjectId(preview.jobId) })
        .lean()
        .exec(),
    );
    expect(job?.rows).toBeUndefined();
    expect(
      await code(
        as('o1', org, () => commitImport(deps, { jobId: preview.jobId, duplicatePolicy: 'skip' })),
      ),
    ).toBe('NOT_FOUND');
  });

  it('refuses an import that would exceed the quota before anything is written', async () => {
    const org = await newOrg('o1');
    const small = { ...deps, contactQuota: 2 };
    const preview = await as('o1', org, () => previewImport(small, { fileName: 'c.csv', csv }));
    expect(preview.overQuota).toBe(true);
    // Over-quota previews keep no rows, so they cannot be committed at all (5c review C5c-05/07).
    expect(
      await code(
        as('o1', org, () => commitImport(small, { jobId: preview.jobId, duplicatePolicy: 'skip' })),
      ),
    ).toBe('NOT_FOUND');
    expect(
      await as('o1', org, () => contacts.Contact.countDocuments({ organizationId: org }).exec()),
    ).toBe(0);
  });
});

describe('export, groups, segments, custom fields (CRM-004/006/007/012)', () => {
  it('exports CSV with formula cells neutralised; marketers need the org setting', async () => {
    const org = await newOrg('o1');
    await addMember(org, 'o1', 'mkt', 'marketer');
    await as('o1', org, () =>
      createContact(deps, { phone: '+919000000002', name: '=HYPERLINK("http://x")' }),
    );
    const csv = await as('o1', org, () => exportContactsCsv(deps));
    expect(csv).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(await code(as('mkt', org, () => exportContactsCsv(deps)))).toBe('FORBIDDEN');
    await core.Organization.updateOne(
      { _id: org },
      { $set: { 'settings.marketerExportEnabled': true } },
    );
    expect(await as('mkt', org, () => exportContactsCsv(deps))).toContain('+919000000002');
  });

  it('groups, segment preview and typed custom fields', async () => {
    const org = await newOrg('o1');
    const a = await as('o1', org, () =>
      createContact(deps, { phone: '+919000000001', tags: ['vip'] }),
    );
    await as('o1', org, () =>
      createContact(deps, { phone: '+919000000002', tags: ['vip', 'mumbai'] }),
    );
    const { groupId } = await as('o1', org, () => createGroup(deps, { name: 'Diwali buyers' }));
    expect(
      (await as('o1', org, () => addContactsToGroup(deps, { groupId, contactIds: [a.contactId] })))
        .added,
    ).toBe(1);
    expect(
      (await as('o1', org, () => previewSegment(deps, { tags: ['vip', 'mumbai'] }))).count,
    ).toBe(1);
    expect((await as('o1', org, () => previewSegment(deps, { groupIds: [groupId] }))).count).toBe(
      1,
    );

    await as('o1', org, () =>
      createCustomField(deps, {
        key: 'city',
        label: 'City',
        type: 'select',
        options: ['Mumbai', 'Pune'],
      }),
    );
    await as('o1', org, () =>
      updateContact(deps, { contactId: a.contactId, data: { customFields: { city: 'Pune' } } }),
    );
    expect(
      await code(
        as('o1', org, () =>
          updateContact(deps, {
            contactId: a.contactId,
            data: { customFields: { city: 'Delhi' } },
          }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
    expect(
      await code(
        as('o1', org, () =>
          updateContact(deps, { contactId: a.contactId, data: { customFields: { unknown: 'x' } } }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
  });
});

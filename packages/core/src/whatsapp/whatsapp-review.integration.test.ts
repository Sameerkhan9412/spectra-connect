/** Regression tests for the independent 5d review (5d-01…14). Synthetic data only. */
import { createDbConnection } from '@spectra/database';
import { startTestReplSet } from '@spectra/database/testing';
import {
  metaInboundTextPayload,
  MockWhatsAppProvider,
  mockProvisionNumber,
  signMetaBody,
} from '@spectra/whatsapp';
import { randomBytes } from 'node:crypto';
import type { Connection, Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerContactModels, type ContactModels } from '../contacts/models';
import { phoneHash } from '../contacts/phone';
import { getExportDownload, requestExport } from '../contacts/queued';
import {
  createContact,
  eraseContact,
  getContact,
  recordOptOut,
  type ContactsDeps,
} from '../contacts/service';
import { runWithContext, systemTenantContext, type RequestContext } from '../context';
import { createJobHandlers } from '../jobs/handlers';
import { registerOutboxModel, runDueEvents, safeErrorText, type OutboxModel } from '../jobs/outbox';
import { registerCoreModels, type CoreModels } from '../models';
import { createSecretBox } from '../secret-box';
import { onCrossTenantAccess } from '../tenant-guard';
import { createOrganization, resolveTenant, type TenancyDeps } from '../tenancy/service';
import { registerWhatsAppModels, type WhatsAppModels } from './models';
import { connectMockNumber, type WhatsAppDeps } from './service';
import { ingestMetaWebhook } from './webhooks';

let stop: () => Promise<void>;
let conn: Connection;
let core: CoreModels;
let cm: ContactModels;
let wa: WhatsAppModels;
let outbox: OutboxModel;
let tenancy: TenancyDeps;
let contacts: ContactsDeps;
let deps: WhatsAppDeps;
let clock: Date;
const secret = 'review-5d-app-secret-not-real';
const box = createSecretBox({ id: 'r1', key: randomBytes(32) });
const tokenKey = 'review-5d-token-key-'.padEnd(40, 'k');

beforeAll(async () => {
  const rs = await startTestReplSet();
  stop = rs.stop;
  conn = await createDbConnection(rs.uri, { autoIndex: true });
  core = registerCoreModels(conn);
  cm = registerContactModels(conn);
  wa = registerWhatsAppModels(conn);
  outbox = registerOutboxModel(conn);
  await conn.syncIndexes();
  const now = () => clock;
  tenancy = { conn, models: core, now, tokenKey, onAccessReduced: () => Promise.resolve() };
  contacts = { conn, core, contacts: cm, now, tokenKey, outbox, box, contactQuota: 1000 };
  deps = {
    conn,
    core,
    wa,
    outbox,
    contacts,
    provider: new MockWhatsAppProvider('r'),
    providerName: 'mock',
    box,
    now,
    metaAppSecret: secret,
  };
  onCrossTenantAccess(() => undefined);
});

afterAll(async () => {
  await conn?.close();
  await stop?.();
});

beforeEach(async () => {
  clock = new Date('2026-12-03T10:00:00Z');
  for (const c of Object.values(conn.collections)) await c.deleteMany({});
});

async function drain() {
  const handlers = createJobHandlers({ wa: deps, tenancy });
  for (let i = 0; i < 20; i++)
    if ((await runDueEvents(outbox, handlers, () => clock)).ran === 0) return;
}

const ctxFor = (userId: string, tenant?: RequestContext['tenant']): RequestContext => ({
  actor: {
    kind: 'user',
    userId,
    sessionId: `s-${userId}`,
    emailVerified: true,
    mfaVerified: true,
    reauthAt: clock,
  },
  ...(tenant ? { tenant } : {}),
  correlationId: 't',
});
async function as<T>(userId: string, org: Types.ObjectId, fn: () => Promise<T>) {
  const r = await resolveTenant(tenancy, userId, org.toString(), 't');
  return runWithContext(ctxFor(userId, r!.tenant), fn);
}
async function connected(owner: string) {
  const { organizationId: org } = await runWithContext(ctxFor(owner), () =>
    createOrganization(tenancy, { name: `Org ${owner}`, contactEmail: `${owner}@example.test` }),
  );
  await as(owner, org, () => connectMockNumber(deps));
  return { org, ids: mockProvisionNumber(org.toString()) };
}
async function deliver(payload: object) {
  const body = Buffer.from(JSON.stringify(payload));
  await ingestMetaWebhook(deps, body, signMetaBody(body, secret));
  await drain();
}
const sys = <T>(org: Types.ObjectId, fn: () => Promise<T>) =>
  runWithContext(systemTenantContext('test', org, 't'), fn);
const inbound = (
  ids: { wabaId: string; phoneNumberId: string },
  id: string,
  text: string,
  at: Date,
  from = '919876543210',
) =>
  metaInboundTextPayload({
    wabaId: ids.wabaId,
    phoneNumberId: ids.phoneNumberId,
    from,
    id,
    text,
    at,
  });

describe('5d-01/02: consent signals respect time and suppression reasons', () => {
  it('a delayed older START cannot undo a newer STOP; signals older than 7 days are ignored', async () => {
    const { org, ids } = await connected('o1');
    const { contactId } = await as('o1', org, () =>
      createContact(contacts, { phone: '+919876543210' }),
    );
    await deliver(inbound(ids, 'w.stop', 'STOP', new Date(clock.getTime() - 60_000)));
    await deliver(inbound(ids, 'w.start-old', 'START', new Date(clock.getTime() - 120_000)));
    expect((await as('o1', org, () => getContact(contacts, contactId))).consent.marketing).toBe(
      'opted_out',
    );

    clock = new Date(clock.getTime() + 8 * 24 * 3600_000);
    await deliver(
      inbound(ids, 'w.start-replay', 'START', new Date(clock.getTime() - 8 * 24 * 3600_000 + 1000)),
    );
    expect((await as('o1', org, () => getContact(contacts, contactId))).consent.marketing).toBe(
      'opted_out',
    );

    await deliver(inbound(ids, 'w.start-new', 'START', clock));
    expect((await as('o1', org, () => getContact(contacts, contactId))).consent.marketing).toBe(
      'opted_in',
    );
  });

  it('START does not lift a suppression from erasure or a staff-recorded opt-out', async () => {
    const { org, ids } = await connected('o1');
    const a = await as('o1', org, () => createContact(contacts, { phone: '+919876543210' }));
    await as('o1', org, () => recordOptOut(contacts, { contactId: a.contactId }));
    clock = new Date(clock.getTime() + 1000);
    await deliver(inbound(ids, 'w.s1', 'START', clock));
    expect((await as('o1', org, () => getContact(contacts, a.contactId))).consent.marketing).toBe(
      'opted_out',
    );

    const b = await as('o1', org, () => createContact(contacts, { phone: '+919000000077' }));
    await as('o1', org, () => eraseContact(contacts, { contactId: b.contactId }));
    clock = new Date(clock.getTime() + 1000);
    await deliver(inbound(ids, 'w.s2', 'START', clock, '919000000077'));
    expect(
      await sys(org, () => cm.Suppression.countDocuments({ organizationId: org }).exec()),
    ).toBe(2);
  });
});

describe('5d-03: export files and erasure propagation', () => {
  it('export files are encrypted at rest and purged when the link expires', async () => {
    const { org } = await connected('o1');
    await as('o1', org, () => createContact(contacts, { phone: '+919876543210', name: 'Asha' }));
    const { exportId } = await as('o1', org, () => requestExport(contacts));
    await drain();
    const doc = await sys(org, () => cm.ExportJob.findOne({ organizationId: org }).lean().exec());
    expect(doc!.file).toMatch(/^v1\.r1\./);
    expect(doc!.file).not.toContain('919876543210');
    expect((await as('o1', org, () => getExportDownload(contacts, exportId))).csv).toContain(
      '+919876543210',
    );
    clock = new Date(clock.getTime() + 16 * 60_000);
    await drain();
    const after = await sys(org, () => cm.ExportJob.findOne({ organizationId: org }).lean().exec());
    expect(after).toMatchObject({ status: 'expired' });
    expect(after!.file).toBeUndefined();
  });

  it('erasure redacts stored webhooks mentioning the person and drops prepared exports', async () => {
    const { org, ids } = await connected('o1');
    const { contactId } = await as('o1', org, () =>
      createContact(contacts, { phone: '+919876543210' }),
    );
    await deliver(inbound(ids, 'w.hello', 'Hello there', clock));
    const hash = phoneHash(tokenKey, '+919876543210');
    expect(await wa.WebhookEvent.countDocuments({ contactRefs: hash })).toBe(1);
    await as('o1', org, () => requestExport(contacts));
    await drain();
    await as('o1', org, () => eraseContact(contacts, { contactId }));
    await drain();
    const ev = await wa.WebhookEvent.findOne().lean();
    expect(ev!.redactedAt).toBeInstanceOf(Date);
    expect(box.decryptString(ev!.payloadEnc)).not.toContain('919876543210');
    const ex = await sys(org, () => cm.ExportJob.findOne({ organizationId: org }).lean().exec());
    expect(ex!.file).toBeUndefined();
  });
});

describe('5d-04/06: tenant-scoped dedup and WABA consistency', () => {
  it('the same change for two organizations applies to both', async () => {
    const a = await connected('o1');
    const b = await connected('o2');
    for (const { org } of [a, b])
      await as(org.equals(a.org) ? 'o1' : 'o2', org, () =>
        createContact(contacts, { phone: '+919876543210' }),
      );
    const pref = (ids: { phoneNumberId: string }) => ({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'user_preferences',
              value: {
                metadata: { phone_number_id: ids.phoneNumberId },
                user_preferences: [
                  {
                    wa_id: '919876543210',
                    category: 'marketing_messages',
                    value: 'stop',
                    timestamp: Math.floor(clock.getTime() / 1000),
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    await deliver(pref(a.ids));
    await deliver(pref(b.ids));
    for (const { org } of [a, b]) {
      const n = await sys(org, () =>
        cm.ConsentRecord.countDocuments({
          organizationId: org,
          scope: 'marketing',
          status: 'opted_out',
        }).exec(),
      );
      expect(n).toBe(1);
    }
  });

  it('a payload naming another WABA than the number’s is quarantined', async () => {
    const a = await connected('o1');
    const b = await connected('o2');
    await deliver(
      inbound({ wabaId: b.ids.wabaId, phoneNumberId: a.ids.phoneNumberId }, 'w.mix', 'STOP', clock),
    );
    expect(await wa.WebhookEvent.findOne().lean()).toMatchObject({ status: 'quarantined' });
    expect(
      await sys(a.org, () => cm.Suppression.countDocuments({ organizationId: a.org }).exec()),
    ).toBe(0);
  });
});

describe('5d-09: stored error text', () => {
  it('drops database key values from driver errors', () => {
    const e = Object.assign(new Error('E11000 duplicate key { phoneE164: "+919876543210" }'), {
      name: 'MongoServerError',
      code: 11000,
    });
    expect(safeErrorText(e)).toBe('MongoServerError (code 11000)');
    expect(safeErrorText(new Error('plain'))).toBe('Error: plain');
  });
});

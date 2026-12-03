/** 5d integration tests: WhatsApp mapping, webhooks, templates, outbox, queued import/export. Synthetic data only. */
import { createDbConnection } from '@spectra/database';
import { startTestReplSet } from '@spectra/database/testing';
import type { AppError } from '@spectra/shared-types';
import {
  metaInboundTextPayload,
  metaTemplateCategoryPayload,
  MockWhatsAppProvider,
  mockProvisionNumber,
  signMetaBody,
} from '@spectra/whatsapp';
import { randomBytes } from 'node:crypto';
import { Types, type Connection } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../authz/roles';
import { registerContactModels, type ContactModels } from '../contacts/models';
import {
  getExportDownload,
  getImportJob,
  listMyExports,
  requestExport,
  requestImportCommit,
} from '../contacts/queued';
import {
  createContact,
  getContact,
  previewImport,
  recordOptIn,
  type ContactsDeps,
} from '../contacts/service';
import { runWithContext, systemTenantContext, type RequestContext } from '../context';
import { createJobHandlers } from '../jobs/handlers';
import { enqueue, registerOutboxModel, runDueEvents, type OutboxModel } from '../jobs/outbox';
import { registerCoreModels, type CoreModels } from '../models';
import { createSecretBox } from '../secret-box';
import { onCrossTenantAccess } from '../tenant-guard';
import {
  acceptInvitation,
  createOrganization,
  inviteMember,
  resolveTenant,
  type TenancyDeps,
} from '../tenancy/service';
import { registerWhatsAppModels, type WhatsAppModels } from './models';
import { connectMockNumber, disconnectNumber, listNumbers, type WhatsAppDeps } from './service';
import {
  createTemplate,
  listTemplates,
  submitTemplate,
  syncTemplates,
  updateTemplate,
} from './templates';
import { ingestMetaWebhook } from './webhooks';

let stop: () => Promise<void>;
let conn: Connection;
let core: CoreModels;
let contactModels: ContactModels;
let wa: WhatsAppModels;
let outbox: OutboxModel;
let tenancy: TenancyDeps;
let contacts: ContactsDeps;
let deps: WhatsAppDeps;
let clock: Date;
const appSecret = 'test-meta-app-secret-not-real';
const box = createSecretBox({ id: 't1', key: randomBytes(32) });

beforeAll(async () => {
  const rs = await startTestReplSet();
  stop = rs.stop;
  conn = await createDbConnection(rs.uri, { autoIndex: true });
  core = registerCoreModels(conn);
  contactModels = registerContactModels(conn);
  wa = registerWhatsAppModels(conn);
  outbox = registerOutboxModel(conn);
  await conn.syncIndexes();
  const tokenKey = 'whatsapp-5d-token-key-'.padEnd(40, 'k');
  const now = () => clock;
  tenancy = { conn, models: core, now, tokenKey, onAccessReduced: () => Promise.resolve() };
  contacts = {
    conn,
    core,
    contacts: contactModels,
    now,
    tokenKey,
    outbox,
    box,
    contactQuota: 1000,
  };
  deps = {
    conn,
    core,
    wa,
    outbox,
    contacts,
    provider: new MockWhatsAppProvider('test'),
    providerName: 'mock',
    box,
    now,
    metaAppSecret: appSecret,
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

const handlers = () => createJobHandlers({ wa: deps, tenancy });
/** Runs the outbox until nothing is due (the worker's loop, synchronously). */
async function drain() {
  for (let i = 0; i < 20; i++) {
    const r = await runDueEvents(outbox, handlers(), () => clock);
    if (r.ran === 0) return;
  }
  throw new Error('outbox did not drain');
}

const ctxFor = (
  userId: string,
  tenant?: RequestContext['tenant'],
  reauth = true,
): RequestContext => ({
  actor: {
    kind: 'user',
    userId,
    sessionId: `s-${userId}`,
    emailVerified: true,
    mfaVerified: true,
    ...(reauth ? { reauthAt: clock } : {}),
  },
  ...(tenant ? { tenant } : {}),
  correlationId: 't',
});

async function as<T>(
  userId: string,
  orgId: Types.ObjectId,
  fn: () => Promise<T>,
  reauth = true,
): Promise<T> {
  const r = await resolveTenant(tenancy, userId, orgId.toString(), 't');
  if (!r) throw new Error(`no membership for ${userId}`);
  return runWithContext(ctxFor(userId, r.tenant, reauth), fn);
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

const sys = <T>(org: Types.ObjectId, fn: () => Promise<T>) =>
  runWithContext(systemTenantContext('test', org, 't'), fn);

const code = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: AppError) => e.code ?? e.name,
  );

async function deliver(payload: object) {
  const body = Buffer.from(JSON.stringify(payload));
  const r = await ingestMetaWebhook(deps, body, signMetaBody(body, appSecret));
  await drain();
  return r;
}

async function connectedOrg(owner: string) {
  const org = await newOrg(owner);
  await as(owner, org, () => connectMockNumber(deps));
  return { org, ids: mockProvisionNumber(org.toString()) };
}

const validTemplate = {
  name: 'order_shipped',
  language: 'en',
  category: 'utility',
  body: 'Hi {{1}}, order {{2}} has shipped.',
  examples: ['Asha', 'A-1001'],
  footer: 'Reply STOP to opt out',
  buttons: [{ type: 'quick_reply', text: 'Track order' }],
};

describe('WhatsApp connection (WA-003/004/005/010/013)', () => {
  it('connects one mock number per org, stores the token encrypted and never returns it', async () => {
    const org = await newOrg('o1');
    await addMember(org, 'o1', 'mkt', 'marketer');
    expect(await code(as('mkt', org, () => connectMockNumber(deps)))).toBe('FORBIDDEN');
    const view = await as('o1', org, () => connectMockNumber(deps));
    expect(view).toMatchObject({ status: 'connected', qualityRating: 'GREEN', provider: 'mock' });
    expect(JSON.stringify(view)).not.toMatch(/token/i);
    expect(await code(as('o1', org, () => connectMockNumber(deps)))).toBe('CONFLICT');
    expect(await as('mkt', org, () => listNumbers(deps))).toHaveLength(1);

    const acc = await sys(org, () =>
      wa.WhatsAppAccount.findOne({ organizationId: org }).lean().exec(),
    );
    expect(acc!.accessTokenEnc).toMatch(/^v1\.t1\./);
    expect(acc!.accessTokenEnc).not.toContain('mock-');
    expect(box.decryptString(acc!.accessTokenEnc!)).toMatch(/^mock-[0-9a-f]{32}$/);
  });

  it('a provider number maps to one organization only (WA-004)', async () => {
    const { org: a, ids } = await connectedOrg('o1');
    const b = await newOrg('o2');
    const err = await sys(b, () =>
      wa.WhatsAppNumber.create({
        organizationId: b,
        accountId: new Types.ObjectId(),
        provider: 'mock',
        phoneNumberId: ids.phoneNumberId,
        displayPhone: '+1 555 0100',
        status: 'connected',
      }),
    ).catch((e: unknown) => e);
    expect(String(err)).toMatch(/duplicate key/i);
    expect(a.equals(b)).toBe(false);
  });

  it('disconnect needs re-authentication, stops the mapping and quarantines later webhooks', async () => {
    const { org, ids } = await connectedOrg('o1');
    const [num] = await as('o1', org, () => listNumbers(deps));
    expect(
      await code(as('o1', org, () => disconnectNumber(deps, { numberId: num!.id }), false)),
    ).toBe('REAUTH_REQUIRED');
    await as('o1', org, () => disconnectNumber(deps, { numberId: num!.id }));
    expect(await as('o1', org, () => listNumbers(deps))).toHaveLength(0);
    const acc = await sys(org, () =>
      wa.WhatsAppAccount.findOne({ organizationId: org }).lean().exec(),
    );
    expect(acc!.status).toBe('disconnected');
    expect(acc!.accessTokenEnc).toBeUndefined();

    await deliver(
      metaInboundTextPayload({
        wabaId: ids.wabaId,
        phoneNumberId: ids.phoneNumberId,
        from: '919876543210',
        id: 'wamid.Q',
        text: 'STOP',
        at: clock,
      }),
    );
    const ev = await wa.WebhookEvent.findOne().lean();
    expect(ev).toMatchObject({ status: 'quarantined', outcome: { quarantined: 1 } });
  });
});

describe('webhook ingress (WA-006/007, SEC-011)', () => {
  it('rejects bad signatures without storing anything; stores verified payloads once, encrypted', async () => {
    const body = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry: [] }));
    expect(
      await ingestMetaWebhook(deps, body, signMetaBody(body, 'wrong-secret-xxxxxxxx')),
    ).toEqual({ status: 'rejected', reason: 'signature' });
    expect(await ingestMetaWebhook(deps, body, undefined)).toEqual({
      status: 'rejected',
      reason: 'signature',
    });
    expect(await wa.WebhookEvent.countDocuments()).toBe(0);
    expect(await outbox.countDocuments()).toBe(0);

    const first = await ingestMetaWebhook(deps, body, signMetaBody(body, appSecret));
    expect(first.status).toBe('accepted');
    expect(await ingestMetaWebhook(deps, body, signMetaBody(body, appSecret))).toEqual({
      status: 'duplicate',
    });
    const ev = await wa.WebhookEvent.findOne().lean();
    expect(ev!.payloadEnc).not.toContain('whatsapp_business_account');
    expect(await outbox.countDocuments({ type: 'webhook.process' })).toBe(1);
    const big = Buffer.alloc(4 * 1024 * 1024 + 1, 32);
    expect(await ingestMetaWebhook(deps, big, signMetaBody(big, appSecret))).toEqual({
      status: 'rejected',
      reason: 'too_large',
    });
  });
});

describe('templates (TPL-001…007)', () => {
  it('validates content against sourced limits and needs a connected account', async () => {
    const org = await newOrg('o1');
    expect(await code(as('o1', org, () => createTemplate(deps, validTemplate)))).toBe('CONFLICT');
    await as('o1', org, () => connectMockNumber(deps));
    const bad = [
      { ...validTemplate, name: 'Order Shipped' },
      { ...validTemplate, body: 'Hi {{1}} and {{3}}', examples: ['a', 'b'] },
      { ...validTemplate, examples: ['only one'] },
      { ...validTemplate, footer: 'x'.repeat(61) },
      { ...validTemplate, buttons: [{ type: 'url', text: 'Go', url: 'http://insecure.example' }] },
      {
        ...validTemplate,
        buttons: Array.from({ length: 3 }, () => ({
          type: 'url',
          text: 'Go',
          url: 'https://example.com',
        })),
      },
      { ...validTemplate, unexpected: true },
    ];
    for (const t of bad)
      expect(await code(as('o1', org, () => createTemplate(deps, t)))).toBe('VALIDATION_FAILED');
    await as('o1', org, () => createTemplate(deps, validTemplate));
    expect(await code(as('o1', org, () => createTemplate(deps, validTemplate)))).toBe('CONFLICT');
  });

  it('submit → mock review by signed webhook → approved; rejected templates can be fixed and resubmitted', async () => {
    const { org } = await connectedOrg('o1');
    await addMember(org, 'o1', 'mkt', 'marketer');
    await addMember(org, 'o1', 'sup', 'support_agent');
    expect(await code(as('sup', org, () => createTemplate(deps, validTemplate)))).toBe('FORBIDDEN');

    const { templateId } = await as('mkt', org, () => createTemplate(deps, validTemplate));
    await as('mkt', org, () => submitTemplate(deps, { templateId }));
    expect((await as('sup', org, () => listTemplates(deps)))[0]).toMatchObject({
      status: 'pending',
    });
    expect(await code(as('mkt', org, () => submitTemplate(deps, { templateId })))).toBe('CONFLICT');
    await drain();
    expect((await as('sup', org, () => listTemplates(deps)))[0]).toMatchObject({
      status: 'approved',
    });

    const r = await as('mkt', org, () =>
      createTemplate(deps, { ...validTemplate, name: 'promo_reject' }),
    );
    await as('mkt', org, () => submitTemplate(deps, { templateId: r.templateId }));
    await drain();
    const rejected = (await as('mkt', org, () => listTemplates(deps))).find(
      (t) => t.name === 'promo_reject',
    );
    expect(rejected).toMatchObject({ status: 'rejected', rejectionReason: 'INVALID_FORMAT' });

    await as('mkt', org, () =>
      updateTemplate(deps, {
        templateId: r.templateId,
        data: { ...validTemplate, body: 'Updated {{1}} {{2}}' },
      }),
    );
    clock = new Date(clock.getTime() + 60_000);
    await as('mkt', org, () => submitTemplate(deps, { templateId: r.templateId }));
    await drain();
    // The second review result is a new change (not swallowed as a duplicate of the first).
    const again = (await as('mkt', org, () => listTemplates(deps))).find(
      (t) => t.name === 'promo_reject',
    );
    expect(again).toMatchObject({ status: 'rejected' });
    const audits = await sys(org, () =>
      core.AuditLog.countDocuments({
        organizationId: org,
        action: 'template.status_changed',
      }).exec(),
    );
    expect(audits).toBe(3);
    expect(
      await code(as('mkt', org, () => updateTemplate(deps, { templateId, data: validTemplate }))),
    ).toBe('CONFLICT');
  });

  it('category changes from the provider are recorded (TPL-008) and sync imports read-only templates (TPL-006)', async () => {
    const { org, ids } = await connectedOrg('o1');
    const { templateId } = await as('o1', org, () => createTemplate(deps, validTemplate));
    await as('o1', org, () => submitTemplate(deps, { templateId }));
    await drain();
    const tpl = await sys(org, () => wa.Template.findOne({ organizationId: org }).lean().exec());
    await deliver(
      metaTemplateCategoryPayload({
        wabaId: ids.wabaId,
        providerTemplateId: tpl!.providerTemplateId!,
        previous: 'utility',
        next: 'marketing',
      }),
    );
    const list = await as('o1', org, () => listTemplates(deps));
    expect(list[0]).toMatchObject({ category: 'utility', providerCategory: 'marketing' });

    expect(await as('o1', org, () => syncTemplates(deps))).toEqual({
      added: 2,
      updated: 0,
      conflicts: 0,
    });
    expect(await as('o1', org, () => syncTemplates(deps))).toEqual({
      added: 0,
      updated: 0,
      conflicts: 0,
    });
    const synced = (await as('o1', org, () => listTemplates(deps))).filter((t) => t.readOnly);
    expect(synced.map((t) => t.name).sort()).toEqual(['order_update', 'welcome_offer']);
  });

  it('a webhook for one org cannot touch another org’s template with the same provider ID', async () => {
    const { org: a, ids } = await connectedOrg('o1');
    const { org: b } = await connectedOrg('o2');
    const ta = await as('o1', a, () => createTemplate(deps, validTemplate));
    const tb = await as('o2', b, () => createTemplate(deps, validTemplate));
    for (const [org, id] of [
      [a, ta.templateId],
      [b, tb.templateId],
    ] as const) {
      await sys(org, () =>
        wa.Template.updateOne(
          { _id: new Types.ObjectId(id), organizationId: org },
          { $set: { status: 'pending', providerTemplateId: '555' } },
        ).exec(),
      );
    }
    await deliver({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: ids.wabaId,
          time: 1,
          changes: [
            {
              field: 'message_template_status_update',
              value: { event: 'APPROVED', message_template_id: '555' },
            },
          ],
        },
      ],
    });
    expect((await as('o1', a, () => listTemplates(deps)))[0]!.status).toBe('approved');
    expect((await as('o2', b, () => listTemplates(deps)))[0]!.status).toBe('pending');
  });
});

describe('inbound consent signals (CRM-009/010, D-033)', () => {
  it('STOP opts out every scope and suppresses; START re-opts-in marketing and utility; replays are idempotent', async () => {
    const { org, ids } = await connectedOrg('o1');
    const { contactId } = await as('o1', org, () =>
      createContact(contacts, { phone: '+919876543210' }),
    );
    await as('o1', org, () =>
      recordOptIn(contacts, {
        contactId,
        data: { scopes: ['marketing', 'utility'], source: 'manual', evidenceNote: 'Form v1' },
      }),
    );
    const inbound = (id: string, text: string) =>
      metaInboundTextPayload({
        wabaId: ids.wabaId,
        phoneNumberId: ids.phoneNumberId,
        from: '919876543210',
        id,
        text,
        at: clock,
      });

    await deliver(inbound('wamid.1', ' stop '));
    let c = await as('o1', org, () => getContact(contacts, contactId));
    expect(c.consent).toEqual({
      marketing: 'opted_out',
      utility: 'opted_out',
      authentication: 'opted_out',
    });
    expect(
      await sys(org, () =>
        contactModels.Suppression.countDocuments({ organizationId: org }).exec(),
      ),
    ).toBe(1);

    // Same message re-delivered in a different batch: no second set of records.
    const before = await sys(org, () =>
      contactModels.ConsentRecord.countDocuments({ organizationId: org }).exec(),
    );
    await deliver({ ...inbound('wamid.1', ' stop '), batch: 2 });
    expect(
      await sys(org, () =>
        contactModels.ConsentRecord.countDocuments({ organizationId: org }).exec(),
      ),
    ).toBe(before);

    await deliver(inbound('wamid.2', 'Hello, is my order ready?'));
    c = await as('o1', org, () => getContact(contacts, contactId));
    expect(c.consent.marketing).toBe('opted_out');

    await deliver(inbound('wamid.3', 'START'));
    c = await as('o1', org, () => getContact(contacts, contactId));
    expect(c.consent).toEqual({
      marketing: 'opted_in',
      utility: 'opted_in',
      authentication: 'opted_out',
    });
    expect(
      await sys(org, () =>
        contactModels.Suppression.countDocuments({ organizationId: org }).exec(),
      ),
    ).toBe(0);
  });

  it('STOP from an unknown number still suppresses it, so a later import cannot opt it in', async () => {
    const { org, ids } = await connectedOrg('o1');
    await deliver(
      metaInboundTextPayload({
        wabaId: ids.wabaId,
        phoneNumberId: ids.phoneNumberId,
        from: '919000011111',
        id: 'wamid.U',
        text: 'UNSUBSCRIBE',
        at: clock,
      }),
    );
    const { contactId } = await as('o1', org, () =>
      createContact(contacts, { phone: '+919000011111' }),
    );
    expect((await as('o1', org, () => getContact(contacts, contactId))).consent.marketing).toBe(
      'opted_out',
    );
  });

  it('marketing preference stop opts out marketing only; resume is evidence, not consent', async () => {
    const { org, ids } = await connectedOrg('o1');
    const { contactId } = await as('o1', org, () =>
      createContact(contacts, { phone: '+919876543210' }),
    );
    await as('o1', org, () =>
      recordOptIn(contacts, {
        contactId,
        data: { scopes: ['marketing', 'utility'], source: 'manual', evidenceNote: 'Form v1' },
      }),
    );
    const pref = (value: 'stop' | 'resume', ts: number) => ({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: ids.wabaId,
          changes: [
            {
              field: 'user_preferences',
              value: {
                metadata: { phone_number_id: ids.phoneNumberId },
                user_preferences: [
                  { wa_id: '919876543210', category: 'marketing_messages', value, timestamp: ts },
                ],
              },
            },
          ],
        },
      ],
    });
    const sec = Math.floor(clock.getTime() / 1000);
    await deliver(pref('stop', sec));
    let c = await as('o1', org, () => getContact(contacts, contactId));
    expect(c.consent).toMatchObject({ marketing: 'opted_out', utility: 'opted_in' });
    await deliver(pref('resume', sec + 1));
    c = await as('o1', org, () => getContact(contacts, contactId));
    expect(c.consent.marketing).toBe('opted_out');
  });
});

describe('queued import and export (CRM-003/012)', () => {
  const csv = 'Mobile,Name\n9123456789,Ravi\n9000000005,Neha\n';

  it('import commit runs in the worker as the requester; removal of the requester fails it cleanly', async () => {
    const org = await newOrg('o1');
    await addMember(org, 'o1', 'mkt', 'marketer');
    const p = await as('mkt', org, () => previewImport(contacts, { fileName: 'a.csv', csv }));
    await as('mkt', org, () =>
      requestImportCommit(contacts, { jobId: p.jobId, duplicatePolicy: 'skip' }),
    );
    expect((await as('mkt', org, () => getImportJob(contacts, p.jobId))).status).toBe('queued');
    expect(
      await code(
        as('mkt', org, () =>
          requestImportCommit(contacts, { jobId: p.jobId, duplicatePolicy: 'skip' }),
        ),
      ),
    ).toBe('NOT_FOUND');
    await drain();
    expect(await as('mkt', org, () => getImportJob(contacts, p.jobId))).toMatchObject({
      status: 'completed',
      counts: { imported: 2 },
    });

    const p2 = await as('mkt', org, () =>
      previewImport(contacts, { fileName: 'b.csv', csv: 'Mobile\n9111111111\n' }),
    );
    await as('mkt', org, () =>
      requestImportCommit(contacts, { jobId: p2.jobId, duplicatePolicy: 'skip' }),
    );
    await sys(org, () =>
      core.Membership.updateOne(
        { organizationId: org, userId: 'mkt' },
        { $set: { status: 'removed' } },
      ).exec(),
    );
    await drain();
    const job = await as('o1', org, () => getImportJob(contacts, p2.jobId));
    expect(job.status).toBe('failed');
    expect(job.failureReason).toMatch(/no longer has access/);
    expect(
      await sys(org, () => contactModels.Contact.countDocuments({ organizationId: org }).exec()),
    ).toBe(2);
  });

  it('an interrupted import is failed with guidance instead of hanging', async () => {
    const org = await newOrg('o1');
    const p = await as('o1', org, () => previewImport(contacts, { fileName: 'a.csv', csv }));
    await as('o1', org, () =>
      requestImportCommit(contacts, { jobId: p.jobId, duplicatePolicy: 'skip' }),
    );
    await sys(org, () =>
      contactModels.ImportJob.updateOne(
        { organizationId: org, _id: new Types.ObjectId(p.jobId) },
        { $set: { status: 'running' } },
      ).exec(),
    );
    await drain();
    const job = await as('o1', org, () => getImportJob(contacts, p.jobId));
    expect(job.status).toBe('failed');
    expect(job.failureReason).toMatch(/interrupted/);
  });

  it('export: queued, downloadable by the requester only, for 15 minutes; 10 per hour', async () => {
    const org = await newOrg('o1');
    await addMember(org, 'o1', 'adm', 'organization_admin');
    await as('o1', org, () =>
      createContact(contacts, { phone: '+919000000002', name: '=HYPERLINK("x")' }),
    );
    const { exportId } = await as('o1', org, () => requestExport(contacts));
    expect((await as('o1', org, () => listMyExports(contacts)))[0]).toMatchObject({
      status: 'queued',
    });
    await drain();
    expect((await as('o1', org, () => listMyExports(contacts)))[0]).toMatchObject({
      status: 'ready',
      rows: 1,
    });
    const file = await as('o1', org, () => getExportDownload(contacts, exportId));
    expect(file.csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(await code(as('adm', org, () => getExportDownload(contacts, exportId)))).toBe(
      'NOT_FOUND',
    );
    clock = new Date(clock.getTime() + 16 * 60_000);
    expect(await code(as('o1', org, () => getExportDownload(contacts, exportId)))).toBe(
      'NOT_FOUND',
    );
    expect((await as('o1', org, () => listMyExports(contacts)))[0]!.status).toBe('expired');

    for (let i = 0; i < 9; i++) await as('o1', org, () => requestExport(contacts));
    expect(await code(as('o1', org, () => requestExport(contacts)))).toBe('RATE_LIMITED');
  });
});

describe('outbox (MSG-004, LLD §7.1)', () => {
  it('retries with backoff, then marks dead; unknown types die at once; expired leases are re-run', async () => {
    let calls = 0;
    const failing = {
      boom: () => {
        calls++;
        return Promise.reject(new Error('transient'));
      },
    };
    await enqueue(outbox, null, { type: 'boom', dedupKey: 'b1', payload: {} }, clock);
    await enqueue(outbox, null, { type: 'boom', dedupKey: 'b1', payload: {} }, clock); // deduplicated
    await enqueue(outbox, null, { type: 'nope', dedupKey: 'n1', payload: {} }, clock);
    expect(await outbox.countDocuments()).toBe(2);

    for (let i = 0; i < 3; i++) {
      await runDueEvents(outbox, failing, () => clock, { maxAttempts: 3 });
      clock = new Date(clock.getTime() + 10 * 60_000);
    }
    expect(calls).toBe(3);
    expect(await outbox.findOne({ dedupKey: 'b1' }).lean()).toMatchObject({
      status: 'dead',
      attempts: 3,
      lastError: 'Error: transient',
    });
    expect(await outbox.findOne({ dedupKey: 'n1' }).lean()).toMatchObject({
      status: 'dead',
      attempts: 1,
    });

    await enqueue(outbox, null, { type: 'ok', dedupKey: 'l1', payload: {} }, clock);
    await outbox.updateOne(
      { dedupKey: 'l1' },
      { $set: { status: 'dispatched', leaseUntil: new Date(clock.getTime() - 1) } },
    );
    let ran = 0;
    await runDueEvents(
      outbox,
      {
        ok: () => {
          ran++;
          return Promise.resolve();
        },
      },
      () => clock,
    );
    expect(ran).toBe(1);
    expect((await outbox.findOne({ dedupKey: 'l1' }).lean())!.status).toBe('done');
  });
});

describe('secret box (WA-005, SEC-006)', () => {
  it('detects tampering and decrypts with rotated keys', () => {
    const k0 = randomBytes(32);
    const old = createSecretBox({ id: 'k0', key: k0 });
    const ct = old.encrypt('token-123');
    const rotated = createSecretBox({ id: 'k1', key: randomBytes(32) }, [{ id: 'k0', key: k0 }]);
    expect(rotated.decryptString(ct)).toBe('token-123');
    expect(rotated.encrypt('x').startsWith('v1.k1.')).toBe(true);
    const parts = ct.split('.');
    parts[4] = Buffer.from('tampered').toString('base64url');
    expect(() => rotated.decrypt(parts.join('.'))).toThrow();
    expect(() => createSecretBox({ id: 'k2', key: randomBytes(32) }).decrypt(ct)).toThrow(
      /unreadable/,
    );
  });
});

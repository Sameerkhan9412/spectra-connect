/** 5i integration tests: platform admin console services and tenant reports. Synthetic data only. */
import { createDbConnection } from '@spectra/database';
import { startTestReplSet } from '@spectra/database/testing';
import { MockPaymentsProvider } from '@spectra/payments';
import type { AppError } from '@spectra/shared-types';
import {
  metaInboundTextPayload,
  mockProvisionNumber,
  MockWhatsAppProvider,
  signMetaBody,
} from '@spectra/whatsapp';
import { randomBytes } from 'node:crypto';
import { trusted } from '@spectra/database';
import type { Types } from 'mongoose';
import { type Connection } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../authz/roles';
import { mockPaymentEmitter, mongoMockPaymentStore, simulateMockCheckout } from '../billing/mock';
import { registerBillingModels, type BillingModels } from '../billing/models';
import { createRechargeOrder, createSubscriptionOrder } from '../billing/payments';
import { seedSyntheticPricing } from '../billing/pricing';
import { balancesOf, type BillingDeps } from '../billing/wallet';
import { createCampaignDeps } from '../campaigns/factory';
import { registerContactModels } from '../contacts/models';
import { createContact, recordOptIn, type ContactsDeps } from '../contacts/service';
import { runWithContext, systemTenantContext, type RequestContext } from '../context';
import { createJobHandlers } from '../jobs/handlers';
import { registerOutboxModel, runDueEvents, type OutboxModel } from '../jobs/outbox';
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
import { registerWhatsAppModels, type WhatsAppModels } from '../whatsapp/models';
import { connectMockNumber, type WhatsAppDeps } from '../whatsapp/service';
import { createTemplate, submitTemplate } from '../whatsapp/templates';
import { ingestMetaWebhook } from '../whatsapp/webhooks';
import { createInboxDeps } from '../inbox/factory';
import { openCase } from '../billing/cases';
import { createCampaign, launchCampaign } from '../campaigns/service';
import { getCampaign } from '../campaigns/views';
import { registerAdminModels } from './models';
import {
  createBreakGlassGrant,
  decideAdjustment,
  listCases,
  listTenants,
  opsOverview,
  readTenantContent,
  replayDeadJob,
  requestAdjustment,
  revokeBreakGlassGrant,
  setFlag,
  setTenantStatus,
  tenantDetail,
  updateCase,
  type AdminDeps,
} from './service';
import { campaignExport, csvCell, overviewReport, usageReport } from '../reports/service';
import { listAdjustments } from './service';
import { big } from '../billing/wallet';
import { listConversations, sendReply, type InboxDeps } from '../inbox/service';

let stop: () => Promise<void>;
let conn: Connection;
let core: CoreModels;
let wa: WhatsAppModels;
let billingModels: BillingModels;
let outbox: OutboxModel;
let tenancy: TenancyDeps;
let contacts: ContactsDeps;
let waDeps: WhatsAppDeps;
let billing: BillingDeps;
let deps: InboxDeps;
let adm: AdminDeps;
const notices: { org: string; subject: string }[] = [];
let clock: Date;
const APP_SECRET = 'test-meta-app-secret-5i-not-real';
const box = createSecretBox({ id: 't1', key: randomBytes(32) });

beforeAll(async () => {
  const rs = await startTestReplSet();
  stop = rs.stop;
  conn = await createDbConnection(rs.uri, { autoIndex: true });
  core = registerCoreModels(conn);
  const contactModels = registerContactModels(conn);
  wa = registerWhatsAppModels(conn);
  billingModels = registerBillingModels(conn);
  outbox = registerOutboxModel(conn);
  const now = () => clock;
  const tokenKey = 'admin-5i-token-key-'.padEnd(40, 'k');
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
  waDeps = {
    conn,
    core,
    wa,
    outbox,
    contacts,
    provider: new MockWhatsAppProvider('test'),
    providerName: 'mock',
    box,
    now,
    metaAppSecret: APP_SECRET,
  };
  billing = {
    conn,
    core,
    billing: billingModels,
    outbox,
    webhooks: wa.WebhookEvent,
    payments: new MockPaymentsProvider(
      mongoMockPaymentStore(billingModels.MockPaymentState),
      mockPaymentEmitter(outbox, now, 0),
      now,
    ),
    box,
    now,
    config: {
      gstRateBps: 1800,
      rechargeMinPaise: 50_000n,
      rechargeMaxPaise: 10_000_000n,
      planPricePaise: 199_900n,
      allowSyntheticPricing: true,
      production: false,
      webhookSecret: 'whsec_test_5g_not_real_000000',
    },
  };
  const c = createCampaignDeps(waDeps, billing);
  c.mockStatusDelayMs = 0;
  deps = createInboxDeps(waDeps, c, { allowSimulation: true });
  adm = {
    conn,
    core,
    admin: registerAdminModels(conn),
    billing,
    campaigns: c,
    wa,
    outbox,
    now: () => clock,
    dualApprovalPaise: 1_000_000n,
  };
  await conn.syncIndexes();
  onCrossTenantAccess(() => undefined);
});

afterAll(async () => {
  await conn?.close();
  await stop?.();
});

beforeEach(async () => {
  clock = new Date('2026-12-03T10:00:00Z');
  for (const c of Object.values(conn.collections)) await c.deleteMany({});
  await seedSyntheticPricing(billing, {
    actor: { kind: 'system', job: 'seed' },
    correlationId: 't',
  });
});

const handlers = () =>
  createJobHandlers({
    wa: waDeps,
    tenancy,
    billing,
    campaigns: deps.c,
    inbox: deps,
    notifyOwners: (org, subject) => {
      notices.push({ org: org.toString(), subject });
      return Promise.resolve();
    },
  });
async function drain(max = 60) {
  for (let i = 0; i < max; i++) {
    const r = await runDueEvents(outbox, handlers(), () => clock);
    if (r.ran === 0) return;
  }
  throw new Error('outbox did not drain');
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
async function as<T>(userId: string, orgId: Types.ObjectId, fn: () => Promise<T>) {
  const r = await resolveTenant(tenancy, userId, orgId.toString(), 't');
  if (!r) throw new Error(`no membership for ${userId}`);
  return runWithContext(ctxFor(userId, r.tenant), fn);
}
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: AppError) => e.code,
  );
const key = () => `k${randomBytes(8).toString('hex')}`;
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
async function wallet(org: Types.ObjectId) {
  return balancesOf(
    (await runWithContext(systemTenantContext('t', org, 't'), () =>
      billingModels.Wallet.findOne({ organizationId: org }).lean(),
    ))!,
  );
}

async function readyOrg(owner: string) {
  const { organizationId: org } = await runWithContext(ctxFor(owner), () =>
    createOrganization(tenancy, { name: `Org ${owner}`, contactEmail: `${owner}@example.test` }),
  );
  const sub = await as(owner, org, () =>
    createSubscriptionOrder(billing, { clientRequestKey: key() }),
  );
  await as(owner, org, () =>
    simulateMockCheckout(billing, { orderId: sub.order.id, outcome: 'success' }),
  );
  const rc = await as(owner, org, () =>
    createRechargeOrder(billing, { creditAmountPaise: '50000', clientRequestKey: key() }),
  );
  await as(owner, org, () =>
    simulateMockCheckout(billing, { orderId: rc.order.id, outcome: 'success' }),
  );
  await as(owner, org, () => connectMockNumber(waDeps));
  const { templateId } = await as(owner, org, () =>
    createTemplate(waDeps, {
      name: 'order_update_5i',
      language: 'en',
      category: 'utility',
      body: 'Hi {{1}}, your order is ready.',
      examples: ['Asha'],
    }),
  );
  await as(owner, org, () => submitTemplate(waDeps, { templateId }));
  await drain();
  return { org, templateId, ids: mockProvisionNumber(org.toString()) };
}

async function inbound(
  ids: { wabaId: string; phoneNumberId: string },
  from: string,
  text: string,
  extra: Record<string, unknown> = {},
) {
  const payload = metaInboundTextPayload({
    wabaId: ids.wabaId,
    phoneNumberId: ids.phoneNumberId,
    from,
    id: `wamid.IN${randomBytes(6).toString('hex')}`,
    text,
    at: clock,
  }) as {
    entry: {
      changes: {
        value: { messages: Record<string, unknown>[]; contacts: Record<string, unknown>[] };
      }[];
    }[];
  };
  Object.assign(payload.entry[0]!.changes[0]!.value.messages[0]!, extra);
  const body = Buffer.from(JSON.stringify(payload));
  await ingestMetaWebhook(waDeps, body, signMetaBody(body, APP_SECRET));
  await drain();
  return payload;
}

/** Stands in for the admin:grant command-line script. */
async function grantPlatformAdmin(
  d: AdminDeps,
  a: { userId: string; email: string; grantedBy: string },
) {
  await d.admin.PlatformAdmin.updateOne(
    { userId: a.userId },
    { $set: { email: a.email, status: 'active', grantedBy: a.grantedBy, grantedAt: clock } },
    { upsert: true },
  );
}

const adminCtx = (
  userId = 'adm1',
  o: { mfa?: boolean; reauth?: boolean } = {},
): RequestContext => ({
  actor: {
    kind: 'platform_admin',
    userId,
    sessionId: `as-${userId}`,
    mfaVerified: o.mfa ?? true,
    ...(o.reauth === false ? {} : { reauthAt: clock }),
  },
  correlationId: 'adm',
});
const asAdmin = <T>(
  fn: () => Promise<T>,
  userId = 'adm1',
  o: { mfa?: boolean; reauth?: boolean } = {},
) => runWithContext(adminCtx(userId, o), fn);
const sys = <T>(org: Types.ObjectId, fn: () => Promise<T>) =>
  runWithContext(systemTenantContext('t', org, 't'), fn);

async function optedIn(owner: string, org: Types.ObjectId, phone: string) {
  const { contactId } = await as(owner, org, () =>
    createContact(contacts, { phone, name: 'Asha', tags: ['vip'] }),
  );
  await as(owner, org, () =>
    recordOptIn(contacts, {
      contactId,
      data: { scopes: ['utility'], source: 'manual', evidenceNote: 'Form' },
    }),
  );
  return contactId;
}
async function numberIdOf(org: Types.ObjectId) {
  return (await sys(org, () =>
    wa.WhatsAppNumber.findOne({ organizationId: org }).lean(),
  ))!._id.toString();
}

describe('platform admin (ADMIN-001…010)', () => {
  beforeEach(async () => {
    notices.length = 0;
    await grantPlatformAdmin(adm, { userId: 'adm1', email: 'adm1@example.test', grantedBy: 'cli' });
  });

  it('requires an MFA-verified platform admin, and re-auth for changes; shows metadata only', async () => {
    const { org } = await readyOrg('t1');
    expect(await code(as('t1', org, () => listTenants(adm, {})))).toBe('FORBIDDEN');
    expect(await code(asAdmin(() => listTenants(adm, {}), 'adm1', { mfa: false }))).toBe(
      'MFA_REQUIRED',
    );
    expect(
      await code(
        asAdmin(
          () =>
            setTenantStatus(adm, {
              organizationId: org.toString(),
              status: 'suspended',
              reason: 'Fraud check',
            }),
          'adm1',
          { reauth: false },
        ),
      ),
    ).toBe('REAUTH_REQUIRED');
    const list = await asAdmin(() => listTenants(adm, { search: 'Org t1' }));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      name: 'Org t1',
      status: 'active',
      members: 1,
      wallet: { availablePaise: '50000' },
    });
    expect(list[0]!.numbers).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain('+91'); // no contact data
    const d = await asAdmin(() => tenantDetail(adm, org.toString()));
    expect(d).toMatchObject({ id: org.toString(), openCases: 0, myGrants: [] });
  });

  it('suspension makes the organization read-only (billing still works), pauses scheduled campaigns, notifies, and is audited', async () => {
    const { org, ids, templateId } = await readyOrg('t2');
    await inbound(ids, '919876543301', 'hello');
    await optedIn('t2', org, '+919876543302');
    const numberId = await numberIdOf(org);
    const { id: campaignId } = await as('t2', org, () =>
      createCampaign(deps.c, {
        name: 'Later',
        numberId,
        templateId,
        audience: { tags: ['vip'] },
        variableMapping: [{ source: 'name', fallback: 'there' }],
      }),
    );
    await as('t2', org, () =>
      launchCampaign(deps.c, campaignId, {
        mode: 'schedule',
        at: new Date(clock.getTime() + 24 * 3600_000).toISOString(),
      }),
    );
    const r = await asAdmin(() =>
      setTenantStatus(adm, {
        organizationId: org.toString(),
        status: 'suspended',
        reason: 'Payment fraud investigation',
      }),
    );
    expect(r).toEqual({ status: 'suspended', pausedCampaigns: 1 });
    expect((await as('t2', org, () => getCampaign(deps.c, campaignId))).status).toBe('paused');
    const conv = (await as('t2', org, () => listConversations(deps, {}))).conversations[0]!; // reads still work
    expect(
      await code(
        as('t2', org, () =>
          sendReply(deps, { conversationId: conv.id, text: 'Hi', clientRequestKey: key() }),
        ),
      ),
    ).toBe('FORBIDDEN');
    expect(
      await code(as('t2', org, () => createContact(contacts, { phone: '+919876543303' }))),
    ).toBe('FORBIDDEN');
    expect(
      await code(
        as('t2', org, () =>
          createRechargeOrder(billing, { creditAmountPaise: '50000', clientRequestKey: key() }),
        ),
      ),
    ).toBe('ok');
    await drain();
    expect(notices).toEqual([
      { org: org.toString(), subject: 'Your organization has been suspended' },
    ]);
    const audit = await sys(org, () =>
      core.AuditLog.find({ organizationId: org, action: 'org.suspended' }).lean(),
    );
    expect(audit[0]!.reason).toBe('Payment fraud investigation');
    expect(await core.PlatformAuditLog.countDocuments({ action: 'org.suspended' })).toBe(1);
    await asAdmin(() =>
      setTenantStatus(adm, {
        organizationId: org.toString(),
        status: 'active',
        reason: 'Investigation closed',
      }),
    );
    expect(
      await code(
        as('t2', org, () =>
          sendReply(deps, { conversationId: conv.id, text: 'Hi', clientRequestKey: key() }),
        ),
      ),
    ).toBe('ok');
  });

  it('feature flags: org > plan > global; they switch features off without touching permissions', async () => {
    const { org, ids, templateId } = await readyOrg('t3');
    await inbound(ids, '919876543311', 'hello');
    const conv = (await as('t3', org, () => listConversations(deps, {}))).conversations[0]!;
    const reply = () =>
      as('t3', org, () =>
        sendReply(deps, { conversationId: conv.id, text: 'Hi', clientRequestKey: key() }),
      );
    await asAdmin(() =>
      setFlag(adm, {
        key: 'inbox_replies',
        scope: 'global',
        enabled: false,
        reason: 'Provider incident',
      }),
    );
    expect(await code(reply())).toBe('FORBIDDEN');
    await asAdmin(() =>
      setFlag(adm, {
        key: 'inbox_replies',
        scope: 'org',
        refId: org.toString(),
        enabled: true,
        reason: 'Pilot customer',
      }),
    );
    expect(await code(reply())).toBe('ok');
    await asAdmin(() =>
      setFlag(adm, {
        key: 'inbox_replies',
        scope: 'global',
        enabled: null,
        reason: 'Incident over',
      }),
    );
    await asAdmin(() =>
      setFlag(adm, {
        key: 'campaigns',
        scope: 'plan',
        refId: 'standard',
        enabled: false,
        reason: 'Plan change test',
      }),
    );
    await optedIn('t3', org, '+919876543312');
    const numberId = await numberIdOf(org);
    const { id } = await as('t3', org, () =>
      createCampaign(deps.c, {
        name: 'Flagged',
        numberId,
        templateId,
        audience: { tags: ['vip'] },
        variableMapping: [{ source: 'name', fallback: 'there' }],
      }),
    );
    expect(await code(as('t3', org, () => launchCampaign(deps.c, id, { mode: 'now' })))).toBe(
      'FORBIDDEN',
    );
    expect(await core.PlatformAuditLog.countDocuments({ action: 'flag.set' })).toBe(4);
  });

  it('adjustments: compensating ledger entries; dual approval above the threshold (U-06)', async () => {
    const { org } = await readyOrg('t4');
    const small = await asAdmin(() =>
      requestAdjustment(adm, {
        organizationId: org.toString(),
        direction: 'credit',
        amountPaise: '5000',
        reason: 'Goodwill credit',
        ticketRef: 'SUP-1',
      }),
    );
    expect(small).toMatchObject({ status: 'applied', singleApprover: false });
    expect((await wallet(org)).available).toBe(55_000n);
    // Above the threshold with one admin: applied and flagged.
    const solo = await asAdmin(() =>
      requestAdjustment(adm, {
        organizationId: org.toString(),
        direction: 'credit',
        amountPaise: '2000000',
        reason: 'Migration balance',
        ticketRef: 'SUP-2',
      }),
    );
    expect(solo).toMatchObject({ status: 'applied', singleApprover: true });
    // With two admins: a second admin must approve.
    await grantPlatformAdmin(adm, { userId: 'adm2', email: 'adm2@example.test', grantedBy: 'cli' });
    const big2 = await asAdmin(() =>
      requestAdjustment(adm, {
        organizationId: org.toString(),
        direction: 'debit',
        amountPaise: '1500000',
        reason: 'Reverse migration error',
        ticketRef: 'SUP-3',
      }),
    );
    expect(big2.status).toBe('pending_approval');
    expect(
      await code(
        asAdmin(() =>
          decideAdjustment(adm, { adjustmentId: big2.id, approve: true, reason: 'Looks right' }),
        ),
      ),
    ).toBe('FORBIDDEN');
    expect(
      await asAdmin(
        () =>
          decideAdjustment(adm, { adjustmentId: big2.id, approve: true, reason: 'Checked ticket' }),
        'adm2',
      ),
    ).toEqual({ status: 'applied' });
    expect(
      await code(
        asAdmin(
          () => decideAdjustment(adm, { adjustmentId: big2.id, approve: true, reason: 'Again' }),
          'adm2',
        ),
      ),
    ).toBe('NOT_FOUND');
    expect((await wallet(org)).available).toBe(55_000n + 2_000_000n - 1_500_000n);
    const entries = await sys(org, () =>
      billingModels.LedgerEntry.find({
        organizationId: org,
        type: trustedIn(['ADJUSTMENT_CREDIT', 'ADJUSTMENT_DEBIT']),
      }).lean(),
    );
    expect(entries).toHaveLength(3);
    expect(
      await sys(org, () =>
        core.AuditLog.countDocuments({ organizationId: org, action: 'wallet.adjusted' }),
      ),
    ).toBe(3);
  });

  it('cases, operations and dead-job replay', async () => {
    const { org } = await readyOrg('t5');
    await openCase(billing, {
      kind: 'payment_not_credited',
      dedupKey: 'pnc:1',
      organizationId: org,
      refs: { paymentId: 'pay_1' },
      openedBy: 'test',
    });
    const [c1] = await asAdmin(() => listCases(adm, {}));
    expect(c1).toMatchObject({ kind: 'payment_not_credited', status: 'open' });
    await asAdmin(() =>
      updateCase(adm, {
        caseId: c1!.id,
        text: 'Refunded manually in the provider dashboard (test)',
      }),
    );
    await asAdmin(() =>
      updateCase(adm, { caseId: c1!.id, text: 'Customer confirmed', resolve: true }),
    );
    expect(await code(asAdmin(() => updateCase(adm, { caseId: c1!.id, text: 'late note' })))).toBe(
      'CONFLICT',
    );
    expect((await asAdmin(() => listCases(adm, { status: 'resolved' })))[0]!.notes).toHaveLength(2);
    const [dead] = await outbox.create([
      {
        type: 'campaigns.maintenance',
        payload: {},
        dedupKey: 'dead:1',
        status: 'dead',
        availableAt: clock,
        attempts: 8,
        lastError: 'boom',
      },
    ]);
    const ops = await asAdmin(() => opsOverview(adm));
    expect(ops.dead.map((d) => d.id)).toContain(dead!._id.toString());
    await asAdmin(() =>
      replayDeadJob(adm, { eventId: dead!._id.toString(), reason: 'Bug fixed in release' }),
    );
    expect((await outbox.findById(dead!._id).lean())!.status).not.toBe('dead');
  });

  it('break-glass: content only under an active grant; owner notified; every read audited', async () => {
    const { org, ids } = await readyOrg('t6');
    await inbound(ids, '919876543321', 'My order is late');
    const read = () =>
      asAdmin(() => readTenantContent(adm, { organizationId: org.toString(), scope: 'messages' }));
    expect(await code(read())).toBe('FORBIDDEN');
    const { grantId } = await asAdmin(() =>
      createBreakGlassGrant(adm, {
        organizationId: org.toString(),
        scope: 'messages',
        reason: 'Customer reports missing replies',
        ticketRef: 'SUP-9',
        minutes: 30,
      }),
    );
    await drain();
    expect(notices).toEqual([
      { org: org.toString(), subject: 'Platform support accessed your organization' },
    ]);
    expect(
      await sys(org, () =>
        core.AuditLog.countDocuments({ organizationId: org, action: 'support.access_granted' }),
      ),
    ).toBe(1);
    const got = await read();
    expect(got.rows.some((r) => 'body' in r && r.body === 'My order is late')).toBe(true);
    expect(
      await code(
        asAdmin(() =>
          readTenantContent(adm, { organizationId: org.toString(), scope: 'contacts' }),
        ),
      ),
    ).toBe('FORBIDDEN'); // other scope
    expect(
      await code(
        asAdmin(
          () => readTenantContent(adm, { organizationId: org.toString(), scope: 'messages' }),
          'adm2',
        ),
      ),
    ).toBe('FORBIDDEN'); // other admin
    expect(await core.PlatformAuditLog.countDocuments({ action: 'support.content_read' })).toBe(1);
    clock = new Date(clock.getTime() + 31 * 60_000);
    expect(await code(read())).toBe('FORBIDDEN'); // expired
    clock = new Date(clock.getTime() - 31 * 60_000);
    await asAdmin(() => revokeBreakGlassGrant(adm, grantId));
    expect(await code(read())).toBe('FORBIDDEN');
  });
});

describe('reports (REPORT-001…005)', () => {
  it('overview and usage from authoritative records; pending/unknown separate; role limits', async () => {
    const { org, ids } = await readyOrg('r1');
    await addMember(org, 'r1', 'ag1', 'support_agent');
    await inbound(ids, '919876543331', 'hi');
    await inbound(ids, '919876540026', 'hi'); // replies to this number fail (undeliverable)
    const convs = (await as('r1', org, () => listConversations(deps, {}))).conversations;
    for (const cv of convs)
      await as('r1', org, () =>
        sendReply(deps, { conversationId: cv.id, text: 'Hello', clientRequestKey: key() }),
      );
    await drain();
    const o = await as('r1', org, () => overviewReport(deps.c, { days: 7 }));
    expect(o.counts.delivered! + o.counts.read!).toBe(1);
    expect(o.counts.failed).toBe(1);
    // An outcome nobody confirmed is reported as unknown, never as delivered (REPORT-005).
    await deps.c.campaigns.Message.collection.updateOne(
      { organizationId: org, status: 'failed' },
      { $set: { status: 'unknown' } },
    );
    const o2 = await as('r1', org, () => overviewReport(deps.c, { days: 7 }));
    expect(o2.counts).toMatchObject({ unknown: 1, failed: 0 });
    expect(o.received).toBe(2);
    expect(o.money).toMatchObject({ spendPaise: '10' });
    expect(o.timezone).toBe('Asia/Kolkata');
    const agent = await as('ag1', org, () => overviewReport(deps.c, {}));
    expect(agent.money).toBeNull();
    expect(await code(as('ag1', org, () => usageReport(deps.c, {})))).toBe('FORBIDDEN');
    const u = await as('r1', org, () => usageReport(deps.c, { days: 30 }));
    expect(u.rows[0]).toMatchObject({ category: 'service', messages: 2, settledPaise: '10' });
    expect(u.rows[0]!.day).toMatch(/^\d{2}-\d{2}-\d{4}$/);
    expect(u.total.messages).toBe(2);
  });

  it('campaign CSV export: permissioned, audited, masked, injection-safe', async () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('+91 98')).toBe("'+91 98");
    expect(csvCell('Asha, R')).toBe('"Asha, R"');
    const { org, templateId } = await readyOrg('r2');
    await addMember(org, 'r2', 'bm2', 'billing_manager');
    await optedIn('r2', org, '+919876543341');
    const { contactId } = await as('r2', org, () =>
      createContact(contacts, { phone: '+919876543342', name: '=cmd|calc', tags: ['vip'] }),
    );
    await as('r2', org, () =>
      recordOptIn(contacts, {
        contactId,
        data: { scopes: ['utility'], source: 'manual', evidenceNote: 'Form' },
      }),
    );
    const numberId = await numberIdOf(org);
    const { id } = await as('r2', org, () =>
      createCampaign(deps.c, {
        name: 'Export me',
        numberId,
        templateId,
        audience: { tags: ['vip'] },
        variableMapping: [{ source: 'name', fallback: 'there' }],
      }),
    );
    await as('r2', org, () => launchCampaign(deps.c, id, { mode: 'now' }));
    await drain();
    const out = await as('r2', org, () => campaignExport(deps.c, id));
    expect(out.csv.charCodeAt(0)).toBe(0xfeff);
    const lines = out.csv.slice(1).trim().split(String.fromCharCode(13, 10));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('Message status');
    expect(out.csv).not.toContain('9876543341');
    expect(out.csv).toContain("'=cmd|calc");
    expect(out.csv).toMatch(/delivered,,,0\.20,\d{2}-12-2026/);
    expect(await code(as('bm2', org, () => campaignExport(deps.c, id)))).toBe('FORBIDDEN');
    const other = await readyOrg('r2x');
    expect(await code(as('r2x', other.org, () => campaignExport(deps.c, id)))).toBe('NOT_FOUND');
    expect(
      await sys(org, () =>
        core.AuditLog.countDocuments({ organizationId: org, action: 'report.exported' }),
      ),
    ).toBe(1);
  });
});

function trustedIn(v: string[]) {
  return trusted({ $in: v }) as unknown as 'ADJUSTMENT_CREDIT';
}

describe('5i review regressions', () => {
  beforeEach(async () => {
    notices.length = 0;
    await grantPlatformAdmin(adm, { userId: 'adm1', email: 'adm1@example.test', grantedBy: 'cli' });
    await grantPlatformAdmin(adm, { userId: 'adm2', email: 'adm2@example.test', grantedBy: 'cli' });
  });

  it('5i-B01: a replayed dead job keeps its attempt count (refund guard stays effective)', async () => {
    const [dead] = await outbox.create([
      {
        type: 'test.flaky',
        payload: {},
        dedupKey: 'dead:r1',
        status: 'dead',
        availableAt: clock,
        attempts: 8,
      },
    ]);
    await asAdmin(() =>
      replayDeadJob(adm, { eventId: dead!._id.toString(), reason: 'Provider outage over' }),
    );
    const seen: number[] = [];
    const flaky = {
      'test.flaky': (_p: unknown, ev: { attempts: number }) => {
        seen.push(ev.attempts);
        return Promise.reject(new Error('still failing'));
      },
    };
    await runDueEvents(outbox, flaky, () => clock);
    expect(seen).toEqual([9]); // never 1: handlers know earlier tries ran
    const after = (await outbox.findById(dead!._id).lean())!;
    expect(after).toMatchObject({ status: 'pending', replays: 1 }); // a replay grants new tries
  });

  it('5i-B02/B03/B06/B07: adjustments are atomic, idempotent, cannot be split past dual approval, and decisions are race-safe', async () => {
    const { org } = await readyOrg('x1');
    const req = (amountPaise: string, clientRequestKey?: string) =>
      asAdmin(() =>
        requestAdjustment(adm, {
          organizationId: org.toString(),
          direction: 'credit',
          amountPaise,
          reason: 'Goodwill credit',
          ticketRef: 'SUP-7',
          ...(clientRequestKey ? { clientRequestKey } : {}),
        }),
      );
    const k = key();
    const first = await req('600000', k);
    expect(first).toMatchObject({ status: 'applied', duplicate: false });
    expect(await req('600000', k)).toMatchObject({ id: first.id, duplicate: true }); // resubmitted form
    const split = await req('600000'); // 24 h total ₹12,000 > ₹10,000 with two admins
    expect(split.status).toBe('pending_approval');
    expect((await wallet(org)).available).toBe(50_000n + 600_000n);
    // The requester may withdraw (not approve) their own request.
    expect(
      await asAdmin(() =>
        decideAdjustment(adm, { adjustmentId: split.id, approve: false, reason: 'Entered twice' }),
      ),
    ).toEqual({ status: 'cancelled' });
    expect(
      await code(
        asAdmin(
          () => decideAdjustment(adm, { adjustmentId: split.id, approve: false, reason: 'Again' }),
          'adm2',
        ),
      ),
    ).toBe('NOT_FOUND');
    // A request from an admin who has since been revoked cannot be approved.
    const p2 = await req('900000');
    await adm.admin.PlatformAdmin.updateOne({ userId: 'adm1' }, { $set: { status: 'revoked' } });
    expect(
      await code(
        asAdmin(
          () => decideAdjustment(adm, { adjustmentId: p2.id, approve: true, reason: 'Checked' }),
          'adm2',
        ),
      ),
    ).toBe('CONFLICT');
    expect(
      await asAdmin(
        () =>
          decideAdjustment(adm, { adjustmentId: p2.id, approve: false, reason: 'Requester left' }),
        'adm2',
      ),
    ).toEqual({ status: 'rejected' });
    await adm.admin.PlatformAdmin.updateOne({ userId: 'adm1' }, { $set: { status: 'active' } });
    // An organization without a wallet: nothing is left behind for a later approval.
    const { organizationId: bare } = await runWithContext(ctxFor('x1b'), () =>
      createOrganization(tenancy, { name: 'No wallet', contactEmail: 'x1b@example.test' }),
    );
    expect(
      await code(
        asAdmin(() =>
          requestAdjustment(adm, {
            organizationId: bare.toString(),
            direction: 'credit',
            amountPaise: '100',
            reason: 'Goodwill credit',
            ticketRef: 'SUP-8',
          }),
        ),
      ),
    ).toBe('NOT_FOUND');
    expect(await adm.admin.Adjustment.countDocuments({ organizationId: bare })).toBe(0);
    // Caps.
    expect(await code(req('100000001'))).toBe('VALIDATION_FAILED');
    const rows = await asAdmin(() => listAdjustments(adm));
    expect(rows.find((r) => r.id === split.id)).toMatchObject({
      status: 'cancelled',
      decisionReason: 'Entered twice',
    });
  });

  it('5i-S01/S06/S09: deletion requests are never cancelled by admins; org flags normalized; content reads visible to the org', async () => {
    const { org, ids } = await readyOrg('x2');
    await core.Organization.collection.updateOne(
      { _id: org },
      { $set: { status: 'pending_deletion' } },
    );
    expect(
      await code(
        asAdmin(() =>
          setTenantStatus(adm, {
            organizationId: org.toString(),
            status: 'active',
            reason: 'Customer asked by phone',
          }),
        ),
      ),
    ).toBe('INVALID_TRANSITION');
    await core.Organization.collection.updateOne({ _id: org }, { $set: { status: 'active' } });
    expect(
      await code(
        asAdmin(() =>
          setFlag(adm, {
            key: 'campaigns',
            scope: 'org',
            refId: 'not-an-id-12',
            enabled: false,
            reason: 'Abuse report',
          }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
    await asAdmin(() =>
      setFlag(adm, {
        key: 'inbox_replies',
        scope: 'org',
        refId: org.toString().toUpperCase(),
        enabled: false,
        reason: 'Abuse report',
      }),
    );
    await inbound(ids, '919876543351', 'hello');
    const conv = (await as('x2', org, () => listConversations(deps, {}))).conversations[0]!;
    expect(
      await code(
        as('x2', org, () =>
          sendReply(deps, { conversationId: conv.id, text: 'Hi', clientRequestKey: key() }),
        ),
      ),
    ).toBe('FORBIDDEN');
    expect(
      await code(
        asAdmin(() =>
          readTenantContent(adm, { organizationId: org.toString(), scope: 'media' as never }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
    await asAdmin(() =>
      createBreakGlassGrant(adm, {
        organizationId: org.toString(),
        scope: 'contacts',
        reason: 'Customer asked for help',
        ticketRef: 'SUP-11',
      }),
    );
    await asAdmin(() =>
      readTenantContent(adm, { organizationId: org.toString(), scope: 'contacts' }),
    );
    expect(
      await sys(org, () =>
        core.AuditLog.countDocuments({ organizationId: org, action: 'support.content_read' }),
      ),
    ).toBe(1);
  });

  it('5i-B04/S08/S09/S11: reports use the amount actually charged; agents see inbox metrics only; CSV and masking hardened', async () => {
    const { org, ids } = await readyOrg('x3');
    await addMember(org, 'x3', 'ag3', 'support_agent');
    await inbound(ids, '919876543361', 'hi');
    const conv = (await as('x3', org, () => listConversations(deps, {}))).conversations[0]!;
    await as('x3', org, () =>
      sendReply(deps, { conversationId: conv.id, text: 'Hello', clientRequestKey: key() }),
    );
    await drain();
    const m = await sys(org, () =>
      deps.c.campaigns.Message.findOne({ organizationId: org, direction: 'out' }).lean(),
    );
    expect(big(m!.billing!.chargedPaise)).toBe(10n);
    // A charge different from the reserved price is what the report shows.
    await deps.c.campaigns.Message.collection.updateOne(
      { _id: m!._id },
      { $set: { 'billing.chargedPaise': 25n } },
    );
    expect((await as('x3', org, () => overviewReport(deps.c, { days: 7 }))).money!.spendPaise).toBe(
      '25',
    );
    const agent = await as('ag3', org, () => overviewReport(deps.c, { days: 7 }));
    expect(agent).toMatchObject({ money: null, activeCampaigns: null });
    expect(await code(as('x3', org, () => overviewReport(deps.c, { days: 5 })))).toBe(
      'VALIDATION_FAILED',
    );
    expect(csvCell(' =1+1')).toBe("' =1+1");
    expect(csvCell(String.fromCharCode(0xff1d) + 'SUM(A1)')).toBe(
      "'" + String.fromCharCode(0xff1d) + 'SUM(A1)',
    );
    expect(csvCell('|cmd')).toBe("'|cmd");
    expect(csvCell('Plain name')).toBe('Plain name');
  });
});

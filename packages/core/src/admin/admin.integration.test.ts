/** 5i integration tests: platform admin console services and tenant reports. Synthetic data only. */
import { createDbConnection } from '@spectra/database';
import { clearCollections, startTestReplSet } from '@spectra/database/testing';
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
import { Types } from 'mongoose';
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
import { registerWhatsAppModels, type WhatsAppModels } from '../whatsapp/models';
import { connectMockNumber, type WhatsAppDeps } from '../whatsapp/service';
import { createTemplate, submitTemplate } from '../whatsapp/templates';
import { ingestMetaWebhook } from '../whatsapp/webhooks';
import { createInboxDeps } from '../inbox/factory';
import { openCase } from '../billing/cases';
import { applyLineOutcome, expireReservationLines } from '../billing/reservations';
import { createCampaign, launchCampaign } from '../campaigns/service';
import { runCampaignMaintenance } from '../campaigns/engine';
import { getCampaign } from '../campaigns/views';
import { registerAdminModels } from './models';
import {
  applyMfaRecovery,
  cancelMyMfaRecovery,
  decideMfaRecovery,
  expireMfaRecoveries,
  listMfaRecoveries,
  mfaRecoveryStats,
  myOpenMfaRecovery,
  requestMfaRecovery,
  requestMfaEscalation,
  decideMfaEscalation,
  confirmEvidenceDeleted,
} from './mfa-recovery';
import {
  listMyNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  queueNotice,
  unreadNotificationCount,
} from '../notifications/service';
import { createMockSender } from '@spectra/email';
import { registerNotificationModels } from '../notifications/models';
import type { NotifyDeps } from '../notifications/service';
import {
  createBreakGlassGrant,
  decideAdjustment,
  expireAdjustments,
  listCases,
  listTenants,
  opsOverview,
  readTenantContent,
  replayDeadJob,
  requestAdjustment,
  resolveUnknownOutcome,
  revokeBreakGlassGrant,
  setFlag,
  setTenantStatus,
  tenantDetail,
  updateCase,
  type AdminDeps,
} from './service';
import { decideMoneyDecision, requestMoneyDecision } from './money-decisions';
import { getHeldFunds, notifyLongHeldFunds } from '../reports/held-funds';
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
const mail = createMockSender();
let notify: NotifyDeps;
const ownerMail = () =>
  mail.sent.filter((m) => m.kind === 'owner_notice').map((m) => m.subject.split(' | ')[0]);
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
    adjustmentExpiryMs: 7 * 24 * 3600_000,
    mfaRecoveryDelayMs: 24 * 3600_000,
  };
  notify = {
    core,
    n: registerNotificationModels(conn),
    outbox,
    now: () => clock,
    directory: { emailOf: (u) => Promise.resolve(`${u}@example.test`) },
    email: { sender: mail, brand: 'Spectra', baseUrl: 'http://localhost:3000' },
    box,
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
  await clearCollections(conn);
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
    notify,
    admin: adm,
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
    mail.sent.length = 0;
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
    expect(ownerMail()).toEqual(['Your organization has been suspended']);
    expect(
      await sys(org, () =>
        notify.n.Notification.countDocuments({ organizationId: org, kind: 'owner_notice' }),
      ),
    ).toBe(1);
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
    expect(ownerMail()).toEqual(['Platform support accessed your organization']);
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
    mail.sent.length = 0;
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

// ---------------------------------------------------------------- Phase 6a

describe('6a notifications (NOTIF-001/002, FS-46)', () => {
  const lowBalance = (org: Types.ObjectId, dedup: string) =>
    enqueue(
      outbox,
      null,
      {
        type: 'billing.notify',
        organizationId: org,
        dedupKey: dedup,
        payload: { organizationId: org.toString(), kind: 'low_balance', availablePaise: '12345' },
      },
      clock,
    );

  beforeEach(() => {
    mail.sent.length = 0;
  });

  it('goes to the roles that can act, in-app and by email, once per event; isolated per user and org', async () => {
    const { org } = await readyOrg('n1');
    await addMember(org, 'n1', 'n1-billing', 'billing_manager');
    await addMember(org, 'n1', 'n1-marketer', 'marketer');
    await addMember(org, 'n1', 'n1-agent', 'support_agent');
    mail.sent.length = 0;
    await lowBalance(org, 'lb:1');
    await drain();
    const lb = mail.sent.filter((m) => m.kind === 'low_balance');
    expect(lb.map((m) => m.to).sort()).toEqual(['n1-billing@example.test', 'n1@example.test']);
    expect(lb[0]!.text).toContain('₹123.45');
    expect(lb[0]!.url).toBe('http://localhost:3000/app/billing');
    // A replayed event (same outbox event) never duplicates rows or emails.
    const ev = await outbox.findOne({ dedupKey: 'lb:1' }).lean();
    await outbox.updateOne({ _id: ev!._id }, { $set: { status: 'pending', availableAt: clock } });
    await drain();
    expect(mail.sent.filter((m) => m.kind === 'low_balance')).toHaveLength(2);
    // Notification centre: own rows only.
    const mine = (await as('n1', org, () => listMyNotifications(notify))).filter(
      (n) => n.kind === 'low_balance',
    );
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ kind: 'low_balance', read: false, link: '/app/billing' });
    expect(await as('n1-marketer', org, () => listMyNotifications(notify))).toHaveLength(0);
    await as('n1', org, () => markAllNotificationsRead(notify)); // setup payment notices
    await sys(org, () =>
      notify.n.Notification.updateOne(
        { organizationId: org, _id: new Types.ObjectId(mine[0]!.id) },
        { $unset: { readAt: '' } },
      ),
    );
    expect(await as('n1', org, () => unreadNotificationCount(notify))).toBe(1);
    expect(await code(as('n1-billing', org, () => markNotificationRead(notify, mine[0]!.id)))).toBe(
      'NOT_FOUND',
    );
    // Another organization's member cannot see or mark it either.
    const { org: other } = await readyOrg('n2');
    expect(await code(as('n2', other, () => markNotificationRead(notify, mine[0]!.id)))).toBe(
      'NOT_FOUND',
    );
    expect(await as('n1', org, () => markNotificationRead(notify, mine[0]!.id))).toEqual({
      link: '/app/billing',
    });
    expect(await as('n1', org, () => unreadNotificationCount(notify))).toBe(0);
    await lowBalance(org, 'lb:2');
    await drain();
    expect(await as('n1', org, () => markAllNotificationsRead(notify))).toEqual({ updated: 1 });
  });

  it('retries transient email failures, dead-letters permanent ones, and skips members who left', async () => {
    const { org } = await readyOrg('n3');
    await addMember(org, 'n3', 'n3-billing', 'billing_manager');
    mail.sent.length = 0;
    mail.failNext(2);
    await lowBalance(org, 'lb:3');
    // Retries are scheduled with backoff; move the clock forward until both mails are out.
    for (let i = 0; i < 6 && mail.sent.filter((m) => m.kind === 'low_balance').length < 2; i++) {
      await drain();
      clock = new Date(clock.getTime() + 10 * 60_000);
    }
    expect(mail.sent.filter((m) => m.kind === 'low_balance')).toHaveLength(2);
    // Permanent rejection: the row is marked failed and the job is dead (operator visible).
    mail.failNext(1, { permanent: true });
    await lowBalance(org, 'lb:4');
    await drain();
    const rows = await sys(org, () =>
      notify.n.Notification.find({ organizationId: org, dedupKey: trusted({ $exists: true }) })
        .sort({ createdAt: 1 })
        .lean(),
    );
    const states = rows
      .slice(-2)
      .map((r) => r.email.state)
      .sort();
    expect(states).toEqual(['failed', 'sent']);
    expect(await outbox.countDocuments({ type: 'email.notification', status: 'dead' })).toBe(1);
    // A member removed before the email goes out is skipped (in-app row stays for the record).
    await sys(org, () =>
      core.Membership.updateOne(
        { organizationId: org, userId: 'n3-billing' },
        { $set: { status: 'removed' } },
      ),
    );
    await lowBalance(org, 'lb:5');
    await drain();
    expect(mail.sent.filter((m) => m.to === 'n3-billing@example.test')).toHaveLength(2);
  });

  it('a completed campaign notifies owners, admins and marketers', async () => {
    const { org } = await readyOrg('n4');
    const id = new (await import('mongoose')).Types.ObjectId();
    await queueNotice(
      outbox,
      null,
      {
        organizationId: org,
        kind: 'campaign_completed',
        data: { campaignId: id.toString(), name: 'Diwali' },
        dedupKey: 'cc:1',
      },
      clock,
    );
    await drain();
    const m = mail.sent.find((x) => x.kind === 'campaign_completed');
    expect(m?.subject).toBe('Campaign finished | Spectra');
    expect(m?.url).toBe(`http://localhost:3000/app/campaigns/${id.toString()}`);
  });
});

describe('6a adjustment expiry (P6-6)', () => {
  beforeEach(async () => {
    mail.sent.length = 0;
    await grantPlatformAdmin(adm, { userId: 'adm1', email: 'adm1@example.test', grantedBy: 'cli' });
    await grantPlatformAdmin(adm, { userId: 'adm2', email: 'adm2@example.test', grantedBy: 'cli' });
  });

  const pending = async (org: Types.ObjectId) => {
    const r = await asAdmin(() =>
      requestAdjustment(adm, {
        organizationId: org.toString(),
        direction: 'credit',
        amountPaise: '2000000',
        reason: 'Goodwill credit',
        ticketRef: 'SUP-61',
      }),
    );
    expect(r.status).toBe('pending_approval');
    return r.id;
  };

  it('expires undecided requests after 7 days: kept, audited, requester emailed, never approvable', async () => {
    const { org } = await readyOrg('e1');
    const before = (await wallet(org)).available;
    const id = await pending(org);
    const a = await adm.admin.Adjustment.findById(id).lean();
    expect(a!.expiresAt!.toISOString()).toBe('2026-12-10T10:00:00.000Z'); // UTC, +7 days
    clock = new Date('2026-12-10T10:00:00.001Z');
    expect(
      await code(
        asAdmin(
          () => decideAdjustment(adm, { adjustmentId: id, approve: true, reason: 'Checked' }),
          'adm2',
        ),
      ),
    ).toBe('CONFLICT');
    expect((await adm.admin.Adjustment.findById(id).lean())!.status).toBe('expired');
    expect(await expireAdjustments(adm)).toBe(0); // idempotent
    await drain();
    // 6a-B03: every active administrator who could act is told, the requester included.
    expect(
      mail.sent
        .filter((m) => m.kind === 'adjustment_expired')
        .map((m) => m.to)
        .sort(),
    ).toEqual(['adm1@example.test', 'adm2@example.test']);
    expect(
      await core.PlatformAuditLog.countDocuments({ action: 'wallet.adjustment_expired' }),
    ).toBe(1);
    expect((await wallet(org)).available).toBe(before);
    const row = (await asAdmin(() => listAdjustments(adm))).find((r) => r.id === id);
    expect(row).toMatchObject({ status: 'expired', canDecide: false, canCancel: false });
  });

  it('simultaneous approval and expiry: exactly one wins', async () => {
    const { org } = await readyOrg('e2');
    const start = (await wallet(org)).available;
    // Just before the deadline: approval wins, expiry finds nothing.
    const a1 = await pending(org);
    clock = new Date('2026-12-10T09:59:59.000Z');
    const [r1, n1] = await Promise.all([
      code(
        asAdmin(
          () => decideAdjustment(adm, { adjustmentId: a1, approve: true, reason: 'Checked' }),
          'adm2',
        ),
      ),
      expireAdjustments(adm),
    ]);
    expect([r1, n1]).toEqual(['ok', 0]);
    expect((await wallet(org)).available).toBe(start + 2_000_000n);
    // Past the deadline: expiry wins, approval is refused, no ledger entry.
    clock = new Date('2026-12-11T10:00:00Z');
    const a2 = await pending(org);
    clock = new Date('2026-12-18T10:00:01Z');
    const [r2, n2] = await Promise.all([
      code(
        asAdmin(
          () => decideAdjustment(adm, { adjustmentId: a2, approve: true, reason: 'Checked' }),
          'adm2',
        ),
      ),
      expireAdjustments(adm),
    ]);
    expect(r2).toBe('CONFLICT');
    expect(n2).toBeLessThanOrEqual(1);
    expect((await adm.admin.Adjustment.findById(a2).lean())!.status).toBe('expired');
    expect((await wallet(org)).available).toBe(start + 2_000_000n);
    expect(
      await core.PlatformAuditLog.countDocuments({ action: 'wallet.adjustment_expired' }),
    ).toBe(1);
  });

  it('6a-B02: the in-transaction deadline guard decides when expiry passes after the pre-check', async () => {
    const { org } = await readyOrg('e3');
    const start = (await wallet(org)).available;
    const before = new Date('2026-12-10T09:59:59Z');
    const after = new Date('2026-12-10T10:00:01Z');
    for (const approve of [true, false]) {
      clock = new Date('2026-12-03T10:00:00Z');
      const id = await pending(org);
      clock = before;
      let calls = 0;
      // Calls 1-2 (re-auth check, pre-check) see the time before the deadline; later ones after.
      const racing = { ...adm, now: () => (++calls <= 2 ? before : after) };
      expect(
        await code(
          asAdmin(
            () => decideAdjustment(racing, { adjustmentId: id, approve, reason: 'Checked late' }),
            'adm2',
          ),
        ),
      ).toBe('CONFLICT');
      expect((await adm.admin.Adjustment.findById(id).lean())!.status).toBe('pending_approval');
    }
    expect((await wallet(org)).available).toBe(start);
    const entries = await sys(org, () =>
      billingModels.LedgerEntry.find({
        organizationId: org,
        type: trustedIn(['ADJUSTMENT_CREDIT', 'ADJUSTMENT_DEBIT']),
      }).lean(),
    );
    expect(entries).toHaveLength(0);
  });

  it('6a-B01: a request from before expiry existed is decided normally inside its window', async () => {
    const { org } = await readyOrg('e4');
    const start = (await wallet(org)).available;
    const id = await pending(org);
    await adm.admin.Adjustment.updateOne({ _id: id }, { $unset: { expiresAt: '' } });
    clock = new Date('2026-12-05T10:00:00Z');
    expect(
      await asAdmin(
        () => decideAdjustment(adm, { adjustmentId: id, approve: true, reason: 'Checked' }),
        'adm2',
      ),
    ).toEqual({ status: 'applied' });
    expect((await wallet(org)).available).toBe(start + 2_000_000n);
    // An old record past its backfilled deadline is still refused.
    const id2 = await pending(org);
    await adm.admin.Adjustment.updateOne({ _id: id2 }, { $unset: { expiresAt: '' } });
    clock = new Date('2026-12-13T10:00:00Z');
    expect(
      await code(
        asAdmin(
          () => decideAdjustment(adm, { adjustmentId: id2, approve: true, reason: 'Checked' }),
          'adm2',
        ),
      ),
    ).toBe('CONFLICT');
    expect((await adm.admin.Adjustment.findById(id2).lean())!.status).toBe('expired');
  });
});

describe('6a owner two-factor recovery (AUTH-012, D-059)', () => {
  const users = new Map<string, { email: string; mfa: boolean }>();
  const resets: string[] = [];
  const valid = {
    reason: 'Owner lost phone; verified on video call',
    ticketRef: 'SUP-77',
    identityChecks: ['video_id_match', 'payment_record'],
    evidenceRef: 'SUP-77 attachment 2',
  };

  beforeEach(async () => {
    mail.sent.length = 0;
    resets.length = 0;
    users.clear();
    adm.identity = {
      emailOf: (u) => Promise.resolve(users.get(u)?.email ?? null),
      findUserByEmail: (e) => {
        const hit = [...users.entries()].find(([, v]) => v.email === e);
        return Promise.resolve(
          hit ? { userId: hit[0], emailVerified: true, mfaEnabled: hit[1].mfa } : null,
        );
      },
      resetMfaForRecovery: (u, rid) => {
        resets.push(`${u}:${rid}`);
        users.get(u)!.mfa = false;
        return Promise.resolve();
      },
    };
    await grantPlatformAdmin(adm, { userId: 'adm1', email: 'adm1@example.test', grantedBy: 'cli' });
    await grantPlatformAdmin(adm, { userId: 'adm2', email: 'adm2@example.test', grantedBy: 'cli' });
  });

  async function owner(userId: string) {
    users.set(userId, { email: `${userId}@example.test`, mfa: true });
    const { org } = await readyOrg(userId);
    return org;
  }
  const request = (email: string, extra: Record<string, unknown> = {}, by = 'adm1') =>
    asAdmin(() => requestMfaRecovery(adm, { email, ...valid, ...extra }), by);

  it('validates identity checks, eligibility and approvers', async () => {
    const org = await owner('m1');
    await addMember(org, 'm1', 'm1-marketer', 'marketer');
    users.set('m1-marketer', { email: 'm1-marketer@example.test', mfa: true });
    users.set('adm1', { email: 'adm1@example.test', mfa: true });
    expect(await code(request('m1@example.test', { identityChecks: ['video_id_match'] }))).toBe(
      'VALIDATION_FAILED',
    );
    expect(
      await code(
        request('m1@example.test', {
          identityChecks: ['registered_email', 'registered_phone_callback'],
        }),
      ),
    ).toBe('VALIDATION_FAILED'); // email or phone alone never proves identity
    expect(await code(request('m1@example.test', { ticketRef: '' }))).toBe('VALIDATION_FAILED');
    expect(await code(request('m1-marketer@example.test'))).toBe('NOT_FOUND'); // owners only
    expect(await code(request('nobody@example.test'))).toBe('NOT_FOUND');
    expect(
      await code(
        asAdmin(() => requestMfaRecovery(adm, { email: 'm1@example.test', ...valid }), 'adm1', {
          reauth: false,
        }),
      ),
    ).toBe('REAUTH_REQUIRED');
    // One administrator cannot do it alone.
    await adm.admin.PlatformAdmin.updateOne({ userId: 'adm2' }, { $set: { status: 'revoked' } });
    expect(await code(request('m1@example.test'))).toBe('CONFLICT');
    await adm.admin.PlatformAdmin.updateOne({ userId: 'adm2' }, { $set: { status: 'active' } });
    const r = await request('m1@example.test');
    expect(await code(request('m1@example.test', {}, 'adm2'))).toBe('CONFLICT'); // one open per user
    expect(
      await code(
        asAdmin(() =>
          decideMfaRecovery(adm, { id: r.id, approve: true, reason: 'Looks right to me' }),
        ),
      ),
    ).toBe('FORBIDDEN'); // the requester cannot approve
    // Admin view never exposes the address in full.
    const rows = await asAdmin(() => listMfaRecoveries(adm), 'adm2');
    expect(rows[0]).toMatchObject({ target: 'm***@example.test', canApprove: true });
    expect(JSON.stringify(rows)).not.toContain('m1@example.test');
  });

  it('second approval, 24 h delay, reset applied once, audited everywhere, owner told at each step', async () => {
    const org = await owner('m2');
    const r = await request('m2@example.test');
    const d = await asAdmin(
      () => decideMfaRecovery(adm, { id: r.id, approve: true, reason: 'Second check done' }),
      'adm2',
    );
    expect(d).toEqual({ status: 'scheduled', effectiveAt: '2026-12-04T10:00:00.000Z' });
    await drain();
    expect(resets).toEqual([]); // not before the delay
    clock = new Date('2026-12-04T10:00:01Z');
    await drain();
    expect(resets).toEqual([`m2:${r.id}`]);
    const rec = await adm.admin.MfaRecovery.findById(r.id).lean();
    expect(rec).toMatchObject({ status: 'completed' });
    expect(rec!.activeKey).toBeUndefined();
    expect(await applyMfaRecovery(adm, r.id)).toBe('skipped'); // idempotent
    expect(resets).toHaveLength(1);
    expect(
      mail.sent
        .filter((m) => m.to === 'm2@example.test' && m.kind.startsWith('mfa_'))
        .map((m) => m.kind),
    ).toEqual(['mfa_recovery_requested', 'mfa_recovery_scheduled', 'mfa_recovery_completed']);
    const actions = (
      await sys(org, () =>
        core.AuditLog.find({
          organizationId: org,
          target: { kind: 'mfa_recovery', id: r.id },
        } as never)
          .sort({ _id: 1 })
          .lean(),
      )
    ).map((a) => a.action);
    expect(actions).toEqual([
      'mfa_recovery.requested',
      'mfa_recovery.approved',
      'mfa_recovery.completed',
    ]);
    expect(await core.PlatformAuditLog.countDocuments({ 'target.id': r.id } as never)).toBe(3);
    // A second reset within the cooldown is refused and recorded for abuse monitoring.
    users.get('m2')!.mfa = true;
    expect(await code(request('m2@example.test', {}, 'adm2'))).toBe('RATE_LIMITED');
    expect(await asAdmin(() => mfaRecoveryStats(adm))).toMatchObject({
      limitHits24h: 1,
      completed24h: 1,
    });
  });

  it('the owner can cancel; pending requests expire; per-admin daily limit', async () => {
    await owner('m3');
    const r = await request('m3@example.test');
    await asAdmin(
      () => decideMfaRecovery(adm, { id: r.id, approve: true, reason: 'Second check done' }),
      'adm2',
    );
    expect(await runWithContext(ctxFor('m3'), () => myOpenMfaRecovery(adm))).toMatchObject({
      status: 'scheduled',
    });
    // 6a-S02: cancelling needs a recent re-authentication.
    const stale = ctxFor('m3');
    if (stale.actor.kind === 'user') delete stale.actor.reauthAt;
    expect(await code(runWithContext(stale, () => cancelMyMfaRecovery(adm)))).toBe(
      'REAUTH_REQUIRED',
    );
    await runWithContext(ctxFor('m3'), () => cancelMyMfaRecovery(adm));
    // The owner's page confirms the cancellation for a short while.
    expect(await runWithContext(ctxFor('m3'), () => myOpenMfaRecovery(adm))).toMatchObject({
      status: 'cancelled',
    });
    clock = new Date('2026-12-05T10:00:00Z');
    await drain();
    expect(resets).toEqual([]);
    expect((await adm.admin.MfaRecovery.findById(r.id).lean())!.status).toBe('cancelled');
    // 6a-S03: after the owner cancelled, a new request needs escalation.
    expect(await code(request('m3@example.test', {}, 'adm2'))).toBe('RATE_LIMITED');
    // Pending without approval: expires after 24 h.
    await owner('m3b');
    const r2 = await request('m3b@example.test');
    clock = new Date('2026-12-06T10:00:01Z');
    expect(await expireMfaRecoveries(adm)).toBe(1);
    expect(await expireMfaRecoveries(adm)).toBe(0);
    expect(
      await code(
        asAdmin(
          () => decideMfaRecovery(adm, { id: r2.id, approve: true, reason: 'Too late now' }),
          'adm2',
        ),
      ),
    ).toBe('NOT_FOUND');
    // Daily limit per administrator (3 in 24 h, counting the one above).
    await owner('m4');
    await owner('m5');
    await request('m4@example.test');
    await request('m5@example.test');
    await owner('m6');
    await request('m6@example.test');
    await owner('m7');
    expect(await code(request('m7@example.test'))).toBe('RATE_LIMITED');
  });

  it('6a-S01/S05: a cancel cannot slip between claim and reset; inactive approvers stop the reset', async () => {
    const org = await owner('m8');
    const r = await request('m8@example.test');
    await asAdmin(
      () => decideMfaRecovery(adm, { id: r.id, approve: true, reason: 'Second check done' }),
      'adm2',
    );
    clock = new Date('2026-12-04T10:00:01Z');
    // The owner tries to cancel while the reset is running: the claimed record is not open.
    let cancelDuringReset = '';
    const id0 = adm.identity!;
    const reset = (u: string, rid: string) => id0.resetMfaForRecovery(u, rid);
    adm.identity = { ...id0 };
    adm.identity.resetMfaForRecovery = async (u, rid) => {
      cancelDuringReset = await code(runWithContext(ctxFor('m8'), () => cancelMyMfaRecovery(adm)));
      return reset(u, rid);
    };
    expect(await applyMfaRecovery(adm, r.id)).toBe('completed');
    expect(cancelDuringReset).toBe('CONFLICT');
    expect((await adm.admin.MfaRecovery.findById(r.id).lean())!.status).toBe('completed');
    const actions = (
      await sys(org, () =>
        core.AuditLog.find({
          organizationId: org,
          target: { kind: 'mfa_recovery', id: r.id },
        } as never)
          .sort({ _id: 1 })
          .lean(),
      )
    ).map((x) => x.action);
    expect(actions).toEqual([
      'mfa_recovery.requested',
      'mfa_recovery.approved',
      'mfa_recovery.completed',
    ]);
    adm.identity = id0;

    // A cancel that lands first wins: the job then changes nothing.
    clock = new Date('2026-12-03T10:00:00Z');
    await owner('m9');
    const r9 = await request('m9@example.test', {}, 'adm2');
    await asAdmin(
      () => decideMfaRecovery(adm, { id: r9.id, approve: true, reason: 'Second check done' }),
      'adm1',
    );
    // 6a-S05: the approving admin is deactivated during the waiting period.
    await adm.admin.PlatformAdmin.updateOne({ userId: 'adm1' }, { $set: { status: 'revoked' } });
    clock = new Date('2026-12-04T10:00:01Z');
    expect(await applyMfaRecovery(adm, r9.id)).toBe('cancelled');
    expect(resets.filter((x) => x.startsWith('m9:'))).toEqual([]);
    expect(await adm.admin.MfaRecovery.findById(r9.id).lean()).toMatchObject({
      status: 'cancelled',
      closeReason: 'An approving administrator is no longer active',
    });
    await adm.admin.PlatformAdmin.updateOne({ userId: 'adm1' }, { $set: { status: 'active' } });
  });

  it('D-065/D-064: configurable limits; escalation approved by another admin, used once; evidence retention', async () => {
    // Configurable: one request per admin per day.
    const tight = { ...adm, mfaRecoveryLimits: { requestsPerAdminPerDay: 1 } };
    await owner('p1');
    await owner('p2');
    const r1 = await asAdmin(() =>
      requestMfaRecovery(tight, { email: 'p1@example.test', ...valid }),
    );
    expect(
      await code(asAdmin(() => requestMfaRecovery(tight, { email: 'p2@example.test', ...valid }))),
    ).toBe('RATE_LIMITED');
    // Escalation: asked by adm1, cannot be self-approved, approved by adm2, used once.
    const esc = await asAdmin(() =>
      requestMfaEscalation(tight, {
        email: 'P2@example.test',
        ticketRef: 'SUP-90',
        reason: 'Owner verified twice; limit hit by an earlier case',
      }),
    );
    expect(
      await code(
        asAdmin(() =>
          decideMfaEscalation(tight, { id: esc.id, approve: true, reason: 'Self approval' }),
        ),
      ),
    ).toBe('FORBIDDEN');
    await asAdmin(
      () => decideMfaEscalation(tight, { id: esc.id, approve: true, reason: 'Ticket reviewed' }),
      'adm2',
    );
    const r2 = await asAdmin(() =>
      requestMfaRecovery(tight, { email: 'p2@example.test', ...valid }),
    );
    expect((await adm.admin.MfaRecovery.findById(r2.id).lean())!.escalationId!.toString()).toBe(
      esc.id,
    );
    expect(await adm.admin.MfaRecoveryEscalation.findById(esc.id).lean()).toMatchObject({
      status: 'used',
    });
    // The escalation is spent: a third request is limited again.
    await owner('p3');
    expect(
      await code(asAdmin(() => requestMfaRecovery(tight, { email: 'p3@example.test', ...valid }))),
    ).toBe('RATE_LIMITED');
    const actions = (await core.PlatformAuditLog.find({}).sort({ _id: 1 }).lean())
      .map((x) => x.action)
      .filter((a) => a.startsWith('mfa_recovery.escalation'));
    expect(actions).toEqual([
      'mfa_recovery.escalation_requested',
      'mfa_recovery.escalation_approved',
    ]);
    // Evidence: due 30 days after the case closes; confirmed once, audited, reference replaced.
    await asAdmin(() =>
      decideMfaRecovery(adm, { id: r1.id, approve: false, reason: 'Withdrawn by requester' }),
    );
    const row = (await asAdmin(() => listMfaRecoveries(adm))).find((x) => x.id === r1.id)!;
    expect(row.evidenceDueAt).toBe('2027-01-02T10:00:00.000Z');
    expect((await asAdmin(() => mfaRecoveryStats(adm))).evidenceOverdue).toBe(0);
    clock = new Date('2027-01-02T10:00:01Z');
    expect((await asAdmin(() => mfaRecoveryStats(adm))).evidenceOverdue).toBe(1);
    await asAdmin(() => confirmEvidenceDeleted(adm, { id: r1.id }));
    expect((await adm.admin.MfaRecovery.findById(r1.id).lean())!.evidenceRef).toBe(
      'deleted 2027-01-02',
    );
    expect(await code(asAdmin(() => confirmEvidenceDeleted(adm, { id: r1.id })))).toBe('NOT_FOUND');
    expect((await asAdmin(() => mfaRecoveryStats(adm))).evidenceOverdue).toBe(0);
  });

  it('6a-S04: every ineligible target gets the same answer; misses are audited and limited', async () => {
    clock = new Date('2026-12-10T10:00:00Z');
    users.set('adm1', { email: 'adm1@example.test', mfa: true });
    await owner('n1');
    users.get('n1')!.mfa = false;
    const misses = ['adm1@example.test', 'adm2@example.test', 'n1@example.test', 'x@example.test'];
    for (const e of misses) {
      const err = await request(e).catch((x: unknown) => x as AppError);
      expect(err).toMatchObject({ code: 'NOT_FOUND' });
    }
    expect(
      await core.PlatformAuditLog.countDocuments({
        action: 'mfa_recovery.lookup_failed',
        'actor.id': 'adm1',
        at: trusted({ $gte: new Date('2026-12-09T10:00:00Z') }),
      } as never),
    ).toBe(4);
    expect(await code(request('y@example.test'))).toBe('NOT_FOUND'); // fifth miss
    expect(await code(request('z@example.test'))).toBe('RATE_LIMITED'); // sixth: limit
  });
});

describe('6c uncertain sends: escalation and admin decision (CR-009, D-070)', () => {
  /** Real replies whose sends ended with no provider answer (never dispatched in the test). */
  async function uncertainReplies(
    owner: string,
    org: Types.ObjectId,
    ids: { wabaId: string; phoneNumberId: string },
    phones: string[],
  ) {
    for (const p of phones) await inbound(ids, p, 'hi'); // inbound drains the queue first
    const out: { messageId: Types.ObjectId; reservationId: Types.ObjectId; pricePaise: bigint }[] =
      [];
    for (const p of phones) {
      const conv = (await as(owner, org, () => listConversations(deps, {}))).conversations.find(
        (c) => c.contactLabel.endsWith(p.slice(-4)),
      )!;
      const r = await as(owner, org, () =>
        sendReply(deps, { conversationId: conv.id, text: 'Hello', clientRequestKey: key() }),
      );
      const messageId = new Types.ObjectId(r.messageId);
      const m = (await sys(org, () =>
        deps.c.campaigns.Message.findOne({ _id: messageId, organizationId: org }).lean(),
      ))!;
      // The provider call timed out: unknown outcome, line waits for reconciliation.
      await deps.c.campaigns.Message.collection.updateOne(
        { _id: messageId },
        { $set: { status: 'unknown', 'dispatch.attemptAt': clock } },
      );
      const reservationId = m.billing!.reservationId!;
      await runWithContext(systemTenantContext('test-send', org, 't'), () =>
        applyLineOutcome(billing, org, reservationId, { kind: 'pending_reconciliation' }),
      );
      const res = await sys(org, () =>
        billingModels().Reservation.findOne({ _id: reservationId, organizationId: org }).lean(),
      );
      out.push({ messageId, reservationId, pricePaise: big(res!.line!.amountPaise) });
    }
    await outbox.deleteMany({ type: trustedIn(['inbox.send', 'messages.send_single']) as never });
    return out;
  }
  const billingModels = () => billing.billing;
  async function twoAdmins() {
    for (const userId of ['adm1', 'adm2']) {
      await grantPlatformAdmin(adm, { userId, email: `${userId}@example.test`, grantedBy: 'test' });
    }
  }
  const chargeInput = (caseId: string) => ({
    kind: 'uncertain_send_charge',
    caseId,
    ticketRef: 'SUP-2001',
    reason: 'Meta billing report lists the message as delivered',
    evidenceSource: 'meta_billing_report',
    evidenceRef: 'billing report row 14',
    providerStatus: 'delivered',
    observedAt: clock.toISOString().slice(0, 10),
  });
  const approval = (decisionId: string) => ({
    decisionId,
    approve: true,
    reason: 'Checked the report',
    evidenceChecked: true,
  });
  async function chargeByTwo(caseId: string) {
    await twoAdmins();
    const { id } = await asAdmin(() => requestMoneyDecision(adm, chargeInput(caseId)));
    await asAdmin(() => decideMoneyDecision(adm, approval(id)), 'adm2');
    return id;
  }
  const caseFor = async (reservationId: Types.ObjectId) =>
    (await asAdmin(() => listCases(adm, { kind: 'unknown_outcome_escalated' }))).find(
      (c) => c.refs.reservationId === reservationId.toString(),
    );
  const msgOf = (org: Types.ObjectId, id: Types.ObjectId) =>
    sys(org, () => deps.c.campaigns.Message.findOne({ _id: id, organizationId: org }).lean());

  it('the window ending never releases funds; an admin releases or charges once, audited', async () => {
    const { org, ids } = await readyOrg('u1');
    const start = await wallet(org);
    const [a, b] = await uncertainReplies('u1', org, ids, ['919876543601', '919876543602']);
    const held = await wallet(org);
    expect(held.reserved).toBe(start.reserved + a!.pricePaise + b!.pricePaise);

    // Not due yet: nothing happens. After the 72 h window: escalated, funds still held.
    expect(await expireReservationLines(billing)).toEqual({ released: 0, escalated: 0 });
    clock = new Date(clock.getTime() + 73 * 3600_000);
    expect(await expireReservationLines(billing)).toEqual({ released: 0, escalated: 2 });
    expect(await expireReservationLines(billing)).toEqual({ released: 0, escalated: 0 });
    expect(await wallet(org)).toEqual(held);
    const ca = (await caseFor(a!.reservationId))!;
    const cb = (await caseFor(b!.reservationId))!;
    expect(ca.status).toBe('open');

    // 6c-F1: a note cannot close the case while the amount is held.
    expect(
      await code(
        asAdmin(() => updateCase(adm, { caseId: ca.id, text: 'Looks fine to me', resolve: true })),
      ),
    ).toBe('CONFLICT');
    // Validation and re-authentication.
    expect(
      await code(
        asAdmin(() =>
          resolveUnknownOutcome(adm, { caseId: ca.id, decision: 'release', reason: 'short' }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
    expect(
      await code(
        asAdmin(
          () =>
            resolveUnknownOutcome(adm, {
              caseId: ca.id,
              decision: 'release',
              reason: 'No record in WhatsApp Manager for that day',
            }),
          'adm1',
          { reauth: false },
        ),
      ),
    ).toBe('REAUTH_REQUIRED');

    // Release: the held amount returns to available; the message is "not confirmed".
    await asAdmin(() =>
      resolveUnknownOutcome(adm, {
        caseId: ca.id,
        decision: 'release',
        reason: 'No record in WhatsApp Manager for that day',
      }),
    );
    const afterRelease = await wallet(org);
    expect(afterRelease.reserved).toBe(held.reserved - a!.pricePaise);
    expect(afterRelease.available).toBe(held.available + a!.pricePaise);
    const ma = (await msgOf(org, a!.messageId))!;
    expect(ma.status).toBe('failed_unreconciled');
    expect(ma.billing!.settlementState).toBe('released');
    // Charge: one administrator cannot; a request and a second administrator are needed.
    await twoAdmins();
    expect(
      await code(
        asAdmin(() =>
          resolveUnknownOutcome(adm, {
            caseId: cb.id,
            decision: 'charge',
            reason: 'Meta billing report lists the message as delivered',
          }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
    // No evidence of delivery, no ticket: refused.
    for (const bad of [{ ticketRef: '' }, { providerStatus: 'sent' }, { evidenceRef: '' }]) {
      expect(
        await code(asAdmin(() => requestMoneyDecision(adm, { ...chargeInput(cb.id), ...bad }))),
      ).toBe('VALIDATION_FAILED');
    }
    const { id } = await asAdmin(() => requestMoneyDecision(adm, chargeInput(cb.id)));
    expect((await wallet(org)).reserved).toBe(afterRelease.reserved);
    expect(await code(asAdmin(() => decideMoneyDecision(adm, approval(id))))).toBe('FORBIDDEN');
    expect(
      await code(asAdmin(() => decideMoneyDecision(adm, approval(id)), 'adm2', { reauth: false })),
    ).toBe('REAUTH_REQUIRED');
    const approvals = await Promise.allSettled(
      [1, 2, 3].map(() => asAdmin(() => decideMoneyDecision(adm, approval(id)), 'adm2')),
    );
    expect(approvals.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const afterCharge = await wallet(org);
    expect(afterCharge.reserved).toBe(start.reserved);
    expect(afterCharge.available).toBe(afterRelease.available);
    const mb = (await msgOf(org, b!.messageId))!;
    expect(mb.billing).toMatchObject({ settlementState: 'settled', billable: true });
    expect(big(mb.billing!.chargedPaise)).toBe(b!.pricePaise);
    // Each case is decided once.
    expect(
      await code(
        asAdmin(() =>
          resolveUnknownOutcome(adm, {
            caseId: cb.id,
            decision: 'release',
            reason: 'Trying to decide a second time',
          }),
        ),
      ),
    ).toBe('CONFLICT');
    // Two admins deciding at once: exactly one wins.
    const resolved = await asAdmin(() =>
      listCases(adm, { status: 'resolved', kind: 'unknown_outcome_escalated' }),
    );
    expect(resolved.map((c) => c.id)).toEqual(expect.arrayContaining([ca.id, cb.id]));
    expect(
      await core.PlatformAuditLog.countDocuments({
        organizationId: org,
        action: trusted({
          $in: ['billing.unknown_outcome_released', 'billing.unknown_outcome_charged'],
        }) as never,
      }),
    ).toBe(2);
  });

  it('simultaneous decisions on one case: exactly one applies', async () => {
    const { org, ids } = await readyOrg('u4');
    const [a] = await uncertainReplies('u4', org, ids, ['919876543611']);
    const held = await wallet(org);
    clock = new Date(clock.getTime() + 73 * 3600_000);
    await expireReservationLines(billing);
    const c = (await caseFor(a!.reservationId))!;
    const results = await Promise.allSettled(
      [1, 2, 3].map(() =>
        asAdmin(() =>
          resolveUnknownOutcome(adm, {
            caseId: c.id,
            decision: 'release',
            reason: 'Concurrent decision test evidence',
          }),
        ),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const after = await wallet(org);
    expect(after.reserved).toBe(held.reserved - a!.pricePaise);
    expect(after.available + after.reserved).toBeLessThanOrEqual(held.available + held.reserved);
  });

  it('held funds are listed per organization and notified once; a release supersedes a pending charge', async () => {
    const { org, ids } = await readyOrg('u6');
    const other = await readyOrg('u7');
    const [a] = await uncertainReplies('u6', org, ids, ['919876543631']);
    const held = () => as('u6', org, () => getHeldFunds(deps.c));
    const notices = (kind: string) =>
      outbox.countDocuments({
        type: 'notify.dispatch',
        organizationId: org,
        'payload.kind': kind,
      } as never);
    let view = await held();
    expect(view.heldForReconciliationPaise).toBe(a!.pricePaise.toString());
    expect(view.items).toMatchObject([{ status: 'waiting_for_confirmation', count: 1 }]);
    expect(BigInt(view.totalPaise)).toBe(
      BigInt(view.availablePaise) + BigInt(view.reservedPaise) + BigInt(view.holdsPaise),
    );
    expect((await as('u7', other.org, () => getHeldFunds(deps.c))).items).toEqual([]);

    // A short-lived hold is not announced.
    expect(await notifyLongHeldFunds(deps.c)).toBe(0);
    clock = new Date(clock.getTime() + 25 * 3600_000);
    expect(await notifyLongHeldFunds(deps.c)).toBe(1);
    expect(await notifyLongHeldFunds(deps.c)).toBe(0);
    expect(await notices('funds_held_long')).toBe(1);

    clock = new Date(clock.getTime() + 48 * 3600_000);
    await expireReservationLines(billing);
    expect(await notices('funds_investigation')).toBe(1);
    view = await held();
    expect(view.items).toMatchObject([{ status: 'under_investigation' }]);

    await twoAdmins();
    const c = (await caseFor(a!.reservationId))!;
    const { id } = await asAdmin(() => requestMoneyDecision(adm, chargeInput(c.id)));
    await asAdmin(() =>
      resolveUnknownOutcome(adm, {
        caseId: c.id,
        decision: 'release',
        reason: 'The evidence was for another message',
      }),
    );
    expect(await code(asAdmin(() => decideMoneyDecision(adm, approval(id)), 'adm2'))).toBe(
      'NOT_FOUND',
    );
    expect((await adm.admin.MoneyDecision.findById(id).lean())!.status).toBe('superseded');
    expect(await notices('funds_released')).toBe(1);
    expect(await notices('funds_charged')).toBe(0);
    expect((await held()).items).toEqual([]);
    await drain(); // the notices render and deliver
  });

  it('review: held funds show names and refunds only to roles that may see that data', async () => {
    const { org, templateId } = await readyOrg('u8');
    await optedIn('u8', org, '+919876540408'); // mock: ambiguous (timeout after send)
    const numberId = await numberIdOf(org);
    const { id: campaignId } = await as('u8', org, () =>
      createCampaign(deps.c, {
        name: 'Secret launch',
        numberId,
        templateId,
        audience: { tags: ['vip'] },
        variableMapping: [{ source: 'name', fallback: 'there' }],
      }),
    );
    const saved = deps.c.mockStatusDelayMs;
    deps.c.mockStatusDelayMs = 30 * 24 * 3600_000;
    try {
      await as('u8', org, () => launchCampaign(deps.c, campaignId, { mode: 'now' }));
      await drain();
    } finally {
      if (saved === undefined) delete deps.c.mockStatusDelayMs;
      else deps.c.mockStatusDelayMs = saved;
    }
    await outbox.deleteMany({ type: 'mock.meta_webhook' });
    await addMember(org, 'u8', 'dev8', 'developer');
    await addMember(org, 'u8', 'mkt8', 'marketer');
    const view = (u: string) => as(u, org, () => getHeldFunds(deps.c));
    const owner = await view('u8');
    expect(owner.items[0]).toMatchObject({ kind: 'campaign', id: campaignId });
    expect(owner.items[0]!.label).toContain('Secret launch');
    const dev = await view('dev8');
    expect(dev.heldForReconciliationPaise).toBe(owner.heldForReconciliationPaise); // totals stay
    expect(dev.totalPaise).toBe(owner.totalPaise);
    expect(dev.items).toMatchObject([{ kind: 'campaign', id: null, label: 'Campaign messages' }]);
    expect(JSON.stringify(dev)).not.toContain(campaignId);
    expect(JSON.stringify(dev)).not.toContain('Secret launch');
    expect((await view('mkt8')).items[0]!.id).toBe(campaignId); // marketers see campaigns
  });

  it('review: the charge request shows the case, message and amount, and approval re-checks them', async () => {
    const { org, ids } = await readyOrg('u9');
    const [a] = await uncertainReplies('u9', org, ids, ['919876543651']);
    clock = new Date(clock.getTime() + 73 * 3600_000);
    await expireReservationLines(billing);
    await twoAdmins();
    const c = (await caseFor(a!.reservationId))!;
    const { id } = await asAdmin(() => requestMoneyDecision(adm, chargeInput(c.id)));
    const m = (await adm.admin.MoneyDecision.findById(id).lean())!;
    expect(m.evidence).toMatchObject({ caseId: c.id, amountPaise: a!.pricePaise.toString() });
    expect(m.evidence.messageId).toMatch(/^[0-9a-f]{24}$/);
    expect(m.effect.chargePaise).toBe(a!.pricePaise.toString());
    // Evidence dated before the message existed is refused.
    expect(
      await code(
        asAdmin(() =>
          requestMoneyDecision(adm, {
            ...chargeInput(c.id),
            ticketRef: 'SUP-2002',
            observedAt: '2020-01-01',
          }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
  });

  it('a late provider status still settles an escalated line and closes its case', async () => {
    const { org, ids } = await readyOrg('u2');
    const [r] = await uncertainReplies('u2', org, ids, ['919876543621']);
    clock = new Date(clock.getTime() + 73 * 3600_000);
    await expireReservationLines(billing);
    const c = (await caseFor(r!.reservationId))!;
    await runWithContext(systemTenantContext('webhook', org, 't'), () =>
      applyLineOutcome(billing, org, r!.reservationId, {
        kind: 'settle',
        messageId: r!.messageId.toString(),
      }),
    );
    const closed = (
      await asAdmin(() => listCases(adm, { status: 'resolved', kind: 'unknown_outcome_escalated' }))
    ).find((x) => x.id === c.id);
    expect(closed?.notes[0]?.text).toMatch(/Closed automatically/);
    expect(
      await code(
        asAdmin(() =>
          resolveUnknownOutcome(adm, {
            caseId: c.id,
            decision: 'release',
            reason: 'Evidence says it was not sent',
          }),
        ),
      ),
    ).toBe('CONFLICT');
  });

  it.each(['release', 'charge'] as const)(
    'campaign lines: an unknown send is escalated at window end and decided by an admin (%s)',
    async (decision) => {
      const owner = decision === 'release' ? 'u3' : 'u5';
      const { org, templateId } = await readyOrg(owner);
      await optedIn(owner, org, '+919876540408'); // mock: ambiguous (timeout after send)
      const numberId = await numberIdOf(org);
      const { id: campaignId } = await as(owner, org, () =>
        createCampaign(deps.c, {
          name: 'Uncertain',
          numberId,
          templateId,
          audience: { tags: ['vip'] },
          variableMapping: [{ source: 'name', fallback: 'there' }],
        }),
      );
      // Meta never answers: the mock's status webhooks are held back for 30 days, then dropped.
      const saved = deps.c.mockStatusDelayMs;
      deps.c.mockStatusDelayMs = 30 * 24 * 3600_000;
      try {
        await as(owner, org, () => launchCampaign(deps.c, campaignId, { mode: 'now' }));
        await drain();
      } finally {
        if (saved === undefined) delete deps.c.mockStatusDelayMs;
        else deps.c.mockStatusDelayMs = saved;
      }
      await outbox.deleteMany({ type: 'mock.meta_webhook' });
      const rec = await sys(org, () =>
        deps.c.campaigns.CampaignRecipient.findOne({ organizationId: org }).lean(),
      );
      expect(rec!.line.status).toBe('pending_reconciliation');
      const held = await wallet(org);
      clock = new Date(clock.getTime() + 73 * 3600_000);
      await runCampaignMaintenance(deps.c);
      await runCampaignMaintenance(deps.c);
      const after = await sys(org, () =>
        deps.c.campaigns.CampaignRecipient.findOne({ _id: rec!._id, organizationId: org }).lean(),
      );
      expect(after!.line.status).toBe('pending_reconciliation');
      expect(after!.line.escalatedAt).toBeInstanceOf(Date);
      expect(await wallet(org)).toEqual(held);
      const cases = (
        await asAdmin(() => listCases(adm, { kind: 'unknown_outcome_escalated' }))
      ).filter((c) => c.refs.recipientId === rec!._id.toString());
      expect(cases).toHaveLength(1);
      expect((await as(owner, org, () => getCampaign(deps.c, campaignId))).status).not.toBe(
        'financially_closed',
      );
      if (decision === 'charge') {
        await chargeByTwo(cases[0]!.id);
      } else {
        await asAdmin(() =>
          resolveUnknownOutcome(adm, {
            caseId: cases[0]!.id,
            decision,
            reason: 'Checked Meta records after a full search',
          }),
        );
      }
      const after2 = await wallet(org);
      expect(after2.reserved).toBe(held.reserved - big(rec!.line.amountPaise));
      expect(after2.available).toBe(
        decision === 'release' ? held.available + big(rec!.line.amountPaise) : held.available,
      );
      const msg = await sys(org, () =>
        deps.c.campaigns.Message.findOne({ _id: rec!.messageId!, organizationId: org }).lean(),
      );
      if (decision === 'release') expect(msg!.status).toBe('failed_unreconciled');
      else expect(msg!.billing).toMatchObject({ settlementState: 'settled', billable: true });
      await drain();
      expect((await as(owner, org, () => getCampaign(deps.c, campaignId))).status).toBe(
        'financially_closed',
      );
    },
  );
});

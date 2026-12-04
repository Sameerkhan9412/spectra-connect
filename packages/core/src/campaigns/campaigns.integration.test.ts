/** 5f integration tests: campaigns end to end on the mock provider and mock payments. Synthetic data only. */
import { createDbConnection } from '@spectra/database';
import { clearCollections, startTestReplSet, testTimeout } from '@spectra/database/testing';
import { MockPaymentsProvider } from '@spectra/payments';
import type { AppError } from '@spectra/shared-types';
import {
  metaTemplateCategoryPayload,
  mockProvisionNumber,
  MockWhatsAppProvider,
  signMetaBody,
} from '@spectra/whatsapp';
import { randomBytes } from 'node:crypto';
import { Types, type Connection } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../authz/roles';
import { mockPaymentEmitter, mongoMockPaymentStore, simulateMockCheckout } from '../billing/mock';
import { registerBillingModels, type BillingModels } from '../billing/models';
import { createRechargeOrder, createSubscriptionOrder } from '../billing/payments';
import {
  createPricingVersion,
  seedSyntheticPricing,
  verifyPricingVersion,
} from '../billing/pricing';
import { reconcileWallet } from '../billing/reconcile';
import { balancesOf, type BillingDeps } from '../billing/wallet';
import { registerContactModels } from '../contacts/models';
import { createContact, eraseContact, recordOptIn, type ContactsDeps } from '../contacts/service';
import { runWithContext, systemTenantContext, type RequestContext } from '../context';
import { createJobHandlers } from '../jobs/handlers';
import { registerOutboxModel, runDueEvents, type OutboxModel } from '../jobs/outbox';
import { scheduleRecurringJobs } from '../jobs/schedule';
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
import { ingestMetaWebhook, processWebhookEvent } from '../whatsapp/webhooks';
import type { CampaignDeps } from './deps';
import { runCampaignMaintenance } from './engine';
import { campaignLineViolations } from './lines';
import { createCampaignDeps } from './factory';
import {
  cancelCampaign,
  createCampaign,
  decideCampaign,
  estimateCampaign,
  launchCampaign,
  pauseCampaign,
  resumeCampaign,
  submitForApproval,
  updateCampaign,
} from './service';
import { getCampaign } from './views';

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
let deps: CampaignDeps;
let clock: Date;
const APP_SECRET = 'test-meta-app-secret-5f-not-real';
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
  const tokenKey = 'campaigns-5f-token-key-'.padEnd(40, 'k');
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
      webhookSecret: 'whsec_test_5f_not_real_000000',
    },
  };
  deps = { ...createCampaignDeps(waDeps, billing), mockStatusDelayMs: 0, batchSize: 50 };
  // createCampaignDeps wired the hooks onto waDeps with the original object; keep them on this one.
  waDeps.hooks = { ...waDeps.hooks! };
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

const handlers = () => createJobHandlers({ wa: waDeps, tenancy, billing, campaigns: deps });
async function drain(max = 60) {
  for (let i = 0; i < max; i++) {
    const r = await runDueEvents(outbox, handlers(), () => clock);
    if (r.ran === 0) return;
  }
  throw new Error('outbox did not drain');
}
async function runOne() {
  return runDueEvents(outbox, handlers(), () => clock, { limit: 1 });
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

/** Owner with paid subscription, ₹`rupees` credit, connected mock number and an approved template. */
async function readyOrg(
  owner: string,
  opts: { rupees?: number; category?: 'utility' | 'marketing'; paySubscription?: boolean } = {},
) {
  const { organizationId: org } = await runWithContext(ctxFor(owner), () =>
    createOrganization(tenancy, { name: `Org ${owner}`, contactEmail: `${owner}@example.test` }),
  );
  if (opts.paySubscription !== false) {
    const { order } = await as(owner, org, () =>
      createSubscriptionOrder(billing, { clientRequestKey: key() }),
    );
    await as(owner, org, () =>
      simulateMockCheckout(billing, { orderId: order.id, outcome: 'success' }),
    );
  }
  if (opts.rupees) {
    const { order } = await as(owner, org, () =>
      createRechargeOrder(billing, {
        creditAmountPaise: String(opts.rupees! * 100),
        clientRequestKey: key(),
      }),
    );
    await as(owner, org, () =>
      simulateMockCheckout(billing, { orderId: order.id, outcome: 'success' }),
    );
  }
  await as(owner, org, () => connectMockNumber(waDeps));
  const { templateId } = await as(owner, org, () =>
    createTemplate(waDeps, {
      name: 'order_update_5f',
      language: 'en',
      category: opts.category ?? 'utility',
      body: 'Hi {{1}}, your order {{2}} is on its way.',
      examples: ['Asha', 'A-1'],
    }),
  );
  await as(owner, org, () => submitTemplate(waDeps, { templateId }));
  await drain();
  const number = await runWithContext(systemTenantContext('t', org, 't'), () =>
    wa.WhatsAppNumber.findOne({ organizationId: org }).lean(),
  );
  return {
    org,
    templateId,
    numberId: number!._id.toString(),
    ids: mockProvisionNumber(org.toString()),
  };
}

async function contact(
  owner: string,
  org: Types.ObjectId,
  phone: string,
  opts: { name?: string; scopes?: string[] } = {},
) {
  const { contactId } = await as(owner, org, () =>
    createContact(contacts, { phone, ...(opts.name ? { name: opts.name } : {}), tags: ['vip'] }),
  );
  if (opts.scopes?.length) {
    await as(owner, org, () =>
      recordOptIn(contacts, {
        contactId,
        data: { scopes: opts.scopes, source: 'manual', evidenceNote: 'Signed form' },
      }),
    );
  }
  return contactId;
}

const mapping = [
  { source: 'name', fallback: 'there' },
  { source: 'static', value: 'A-77' },
];

describe('campaign lifecycle (CAM-001…010, BILL-013/014, MSG-002)', () => {
  it('estimate → launch → send → statuses → settlement → financially closed; invariants hold', async () => {
    const { org, templateId, numberId } = await readyOrg('o1', { rupees: 500 });
    await contact('o1', org, '+919876543210', { name: 'Asha', scopes: ['utility'] }); // delivered
    await contact('o1', org, '+919876540131', { name: 'Ravi', scopes: ['utility'] }); // fails after sent
    await contact('o1', org, '+919876540408', { scopes: ['utility'] }); // ambiguous; fallback name
    await contact('o1', org, '+919812345678', { name: 'Nina' }); // no consent
    await contact('o1', org, '+919812345679', { name: 'Omar', scopes: ['marketing'] }); // marketing only
    const { id } = await as('o1', org, () =>
      createCampaign(deps, {
        name: 'Order updates',
        numberId,
        templateId,
        audience: { tags: ['vip'] },
        variableMapping: mapping,
      }),
    );
    const est = await as('o1', org, () => estimateCampaign(deps, id));
    expect(est).toMatchObject({
      eligible: 3,
      excluded: { no_consent: 2 },
      totalPaise: '60',
      synthetic: true,
      category: 'utility',
    });
    expect(await as('o1', org, () => launchCampaign(deps, id, { mode: 'now' }))).toEqual({
      status: 'launching',
    });
    expect(await code(as('o1', org, () => launchCampaign(deps, id, { mode: 'now' })))).toBe(
      'INVALID_TRANSITION',
    );
    await drain();
    const view = await as('o1', org, () => getCampaign(deps, id));
    expect(view.status).toBe('financially_closed');
    expect(view.report.snapshot).toBe(5);
    expect(view.report.states).toMatchObject({
      excluded: 2,
      delivered: 2,
      failed: 1,
      unknown: 0,
      queued: 0,
    });
    expect(view.report.money).toMatchObject({
      reservedPaise: '60',
      chargedPaise: '40',
      returnedPaise: '20',
      heldPaise: '0',
      openLines: 0,
    });
    const w = await wallet(org);
    expect(w).toMatchObject({ available: 50_000n - 40n, reserved: 0n, outstanding: 0n });
    expect(await reconcileWallet(billing, org, 't')).toEqual([]);
    // Ambiguous submission was never resent and was billed through the callback correlation.
    const msgs = await runWithContext(systemTenantContext('t', org, 't'), () =>
      deps.campaigns.Message.find({ organizationId: org }).lean(),
    );
    expect(msgs).toHaveLength(3);
    const amb = msgs.find((m) => m.recipient.phoneE164!.endsWith('0408'))!;
    expect(amb.status).toBe('delivered');
    expect(amb.providerMessageId).toMatch(/^wamid\.MOCKAMB/);
    expect(msgs.find((m) => m.recipient.phoneE164!.endsWith('0408'))!.params).toEqual([
      'there',
      'A-77',
    ]);
  });

  it('launch guards: subscription, funds (shortfall), empty audience, approval workflow and roles', async () => {
    const unpaid = await readyOrg('o2', { paySubscription: false, rupees: 500 });
    await contact('o2', unpaid.org, '+919876543210', { name: 'A', scopes: ['utility'] });
    const c1 = await as('o2', unpaid.org, () =>
      createCampaign(deps, {
        name: 'x',
        numberId: unpaid.numberId,
        templateId: unpaid.templateId,
        audience: { tags: ['vip'] },
        variableMapping: mapping,
      }),
    );
    expect(
      await code(as('o2', unpaid.org, () => launchCampaign(deps, c1.id, { mode: 'now' }))),
    ).toBe('CONFLICT');

    const broke = await readyOrg('o3');
    await contact('o3', broke.org, '+919876543210', { name: 'A', scopes: ['utility'] });
    const c2 = await as('o3', broke.org, () =>
      createCampaign(deps, {
        name: 'x',
        numberId: broke.numberId,
        templateId: broke.templateId,
        audience: { tags: ['vip'] },
        variableMapping: mapping,
      }),
    );
    expect(
      await code(as('o3', broke.org, () => launchCampaign(deps, c2.id, { mode: 'now' }))),
    ).toBe('INSUFFICIENT_FUNDS');
    const empty = await as('o3', broke.org, () =>
      createCampaign(deps, {
        name: 'e',
        numberId: broke.numberId,
        templateId: broke.templateId,
        audience: { tags: ['nobody'] },
      }),
    );
    expect(
      await code(as('o3', broke.org, () => launchCampaign(deps, empty.id, { mode: 'now' }))),
    ).toBe('CONFLICT');

    const { org, numberId, templateId } = await readyOrg('o4', { rupees: 500 });
    await addMember(org, 'o4', 'mkt4', 'marketer');
    await addMember(org, 'o4', 'bil4', 'billing_manager');
    await core.Organization.updateOne(
      { _id: org },
      { $set: { 'settings.campaignApprovalRequired': true } },
    );
    await contact('o4', org, '+919876543210', { name: 'A', scopes: ['utility'] });
    const c = await as('mkt4', org, () =>
      createCampaign(deps, {
        name: 'needs ok',
        numberId,
        templateId,
        audience: { tags: ['vip'] },
        variableMapping: mapping,
      }),
    );
    expect(await code(as('bil4', org, () => updateCampaign(deps, c.id, { name: 'hijack' })))).toBe(
      'FORBIDDEN',
    );
    expect(await code(as('mkt4', org, () => launchCampaign(deps, c.id, { mode: 'now' })))).toBe(
      'FORBIDDEN',
    );
    await as('mkt4', org, () => submitForApproval(deps, c.id));
    expect(await code(as('mkt4', org, () => decideCampaign(deps, c.id, { approve: true })))).toBe(
      'FORBIDDEN',
    );
    await as('o4', org, () => decideCampaign(deps, c.id, { approve: true, comment: 'Looks good' }));
    expect(await as('mkt4', org, () => launchCampaign(deps, c.id, { mode: 'now' }))).toEqual({
      status: 'launching',
    });
    await drain();
    expect((await as('bil4', org, () => getCampaign(deps, c.id))).status).toBe(
      'financially_closed',
    );
    // Tenant isolation: another organization sees nothing.
    expect(await code(as('o2', unpaid.org, () => getCampaign(deps, c.id)))).toBe('NOT_FOUND');
  });

  it(
    'pause stops sending, resume continues; cancel releases every unsent line (CAM-008, BILL-015)',
    async () => {
      const { org, numberId, templateId } = await readyOrg('o5', { rupees: 500 });
      for (let i = 0; i < 60; i++)
        await contact('o5', org, `+9198765${String(10000 + i)}`, {
          name: `C${i}`,
          scopes: ['utility'],
        });
      deps.batchSize = 20;
      const a = await as('o5', org, () =>
        createCampaign(deps, {
          name: 'pausable',
          numberId,
          templateId,
          audience: { tags: ['vip'] },
          variableMapping: mapping,
        }),
      );
      await as('o5', org, () => launchCampaign(deps, a.id, { mode: 'now' }));
      await runOne(); // launch job only
      expect((await as('o5', org, () => getCampaign(deps, a.id))).status).toBe('running');
      await as('o5', org, () => pauseCampaign(deps, a.id));
      await drain();
      let v = await as('o5', org, () => getCampaign(deps, a.id));
      expect(v).toMatchObject({ status: 'paused', pauseReason: 'paused_by_user' });
      expect(v.report.states.queued).toBe(60);
      await as('o5', org, () => resumeCampaign(deps, a.id));
      await drain();
      v = await as('o5', org, () => getCampaign(deps, a.id));
      expect(v.status).toBe('financially_closed');
      // +91 98765 10026 ends in 0026: the mock's undeliverable scenario.
      expect(v.report.states).toMatchObject({ delivered: 59, failed: 1 });

      const b = await as('o5', org, () =>
        createCampaign(deps, {
          name: 'cancel me',
          numberId,
          templateId,
          audience: { tags: ['vip'] },
          variableMapping: mapping,
        }),
      );
      const before = await wallet(org);
      await as('o5', org, () => launchCampaign(deps, b.id, { mode: 'now' }));
      await runOne();
      expect((await wallet(org)).reserved).toBe(1200n);
      await as('o5', org, () => cancelCampaign(deps, b.id));
      await drain();
      v = await as('o5', org, () => getCampaign(deps, b.id));
      expect(v.status).toBe('financially_closed');
      expect(v.report.states.excluded).toBe(60);
      expect(await wallet(org)).toMatchObject({ available: before.available, reserved: 0n });
      expect(await reconcileWallet(billing, org, 't')).toEqual([]);
      deps.batchSize = 50;
    },
    testTimeout(120_000),
  );

  it('scheduled start at its time, missed start after the lateness window (CAM-011, SM-001)', async () => {
    const { org, numberId, templateId } = await readyOrg('o6', { rupees: 500 });
    await contact('o6', org, '+919876543210', { name: 'A', scopes: ['utility'] });
    const mk = (name: string) =>
      as('o6', org, () =>
        createCampaign(deps, {
          name,
          numberId,
          templateId,
          audience: { tags: ['vip'] },
          variableMapping: mapping,
        }),
      );
    const a = await mk('later');
    expect(
      await code(
        as('o6', org, () =>
          launchCampaign(deps, a.id, { mode: 'schedule', at: new Date(clock.getTime() + 60_000) }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
    await as('o6', org, () =>
      launchCampaign(deps, a.id, { mode: 'schedule', at: new Date(clock.getTime() + 10 * 60_000) }),
    );
    expect((await wallet(org)).reserved).toBe(0n); // nothing held while scheduled (CAM-006)
    const b = await mk('missed');
    await as('o6', org, () =>
      launchCampaign(deps, b.id, { mode: 'schedule', at: new Date(clock.getTime() + 10 * 60_000) }),
    );
    await as('o6', org, () => pauseCampaign(deps, b.id));
    clock = new Date(clock.getTime() + 10 * 60_000);
    await runCampaignMaintenance(deps);
    await drain();
    expect((await as('o6', org, () => getCampaign(deps, a.id))).status).toBe('financially_closed');
    clock = new Date(clock.getTime() + 2 * 3600_000);
    expect(await as('o6', org, () => resumeCampaign(deps, b.id))).toEqual({
      status: 'failed_missed',
    });
    await scheduleRecurringJobs(outbox, clock); // the worker's scheduler path also works
    await drain();
  });

  it('6a1-B04: a schedule without an authorized cost waits for approval; resuming records the approval', async () => {
    const { org, numberId, templateId } = await readyOrg('o6q', { rupees: 500 });
    await contact('o6q', org, '+919876543298', { name: 'A', scopes: ['utility'] });
    const c = await as('o6q', org, () =>
      createCampaign(deps, {
        name: 'legacy schedule',
        numberId,
        templateId,
        audience: { tags: ['vip'] },
        variableMapping: mapping,
      }),
    );
    await as('o6q', org, () =>
      launchCampaign(deps, c.id, { mode: 'schedule', at: new Date(clock.getTime() + 10 * 60_000) }),
    );
    // As if scheduled before D-066: no authorized cost stored.
    await runWithContext(systemTenantContext('t', org, 't'), () =>
      deps.campaigns.Campaign.updateOne(
        { _id: c.id, organizationId: org },
        { $unset: { 'schedule.authorizedTotalPaise': '' } },
      ),
    );
    clock = new Date(clock.getTime() + 10 * 60_000);
    await runCampaignMaintenance(deps);
    await drain();
    const paused = await runWithContext(systemTenantContext('t', org, 't'), () =>
      deps.campaigns.Campaign.findOne({ _id: c.id, organizationId: org }).lean(),
    );
    expect(paused).toMatchObject({
      status: 'paused',
      lastLaunchError: { code: 'COST_APPROVAL_REQUIRED' },
    });
    expect((await wallet(org)).reserved).toBe(0n);
    expect(await as('o6q', org, () => resumeCampaign(deps, c.id))).toEqual({ status: 'launching' });
    const approvals = await runWithContext(systemTenantContext('t', org, 't'), () =>
      core.AuditLog.find({ organizationId: org, action: 'campaign.cost_approved' }).lean(),
    );
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.diff).toMatchObject({ startsNow: true });
    await drain();
  });

  it('D-066: a scheduled campaign pauses at start when prices rose above the authorized cost; resuming approves', async () => {
    const { org, numberId, templateId } = await readyOrg('o6p', { rupees: 500 });
    await contact('o6p', org, '+919876543299', { name: 'A', scopes: ['utility'] });
    const c = await as('o6p', org, () =>
      createCampaign(deps, {
        name: 'price rise',
        numberId,
        templateId,
        audience: { tags: ['vip'] },
        variableMapping: mapping,
      }),
    );
    await as('o6p', org, () =>
      launchCampaign(deps, c.id, { mode: 'schedule', at: new Date(clock.getTime() + 10 * 60_000) }),
    );
    const stored = await runWithContext(systemTenantContext('t', org, 't'), () =>
      deps.campaigns.Campaign.findOne({ _id: c.id, organizationId: org }).lean(),
    );
    const authorized = BigInt(stored!.schedule!.authorizedTotalPaise!);
    expect(authorized).toBeGreaterThan(0n);
    // A higher price becomes effective before the start (urgent exception, second admin).
    const adminCtx = (userId: string): RequestContext => ({
      actor: { kind: 'platform_admin', userId, sessionId: 'a', mfaVerified: true, reauthAt: clock },
      correlationId: 'a',
    });
    const pv = await runWithContext(adminCtx('super-1'), () =>
      createPricingVersion(billing, {
        scope: { kind: 'global' },
        effectiveFrom: new Date(clock.getTime() + 5 * 60_000).toISOString(),
        rates: [
          {
            category: 'utility',
            market: 'IN',
            sourceCurrency: 'INR',
            sourceAmount: '9.00',
            fxRate: '1',
          },
        ],
        markup: { type: 'bps', bps: 0 },
        synthetic: true,
      }),
    );
    await runWithContext(adminCtx('super-2'), () =>
      verifyPricingVersion(billing, {
        id: pv.id,
        changeReason: 'Test: provider raised utility rates',
        urgentReason: 'Test: provider change effective at once',
      }),
    );
    clock = new Date(clock.getTime() + 10 * 60_000);
    await runCampaignMaintenance(deps);
    await drain();
    const paused = await runWithContext(systemTenantContext('t', org, 't'), () =>
      deps.campaigns.Campaign.findOne({ _id: c.id, organizationId: org }).lean(),
    );
    expect(paused).toMatchObject({
      status: 'paused',
      pauseReason: 'price_increased',
      lastLaunchError: { code: 'PRICE_INCREASED' },
    });
    expect((await wallet(org)).reserved).toBe(0n); // nothing reserved at the higher price
    expect(
      await outbox.countDocuments({
        type: 'billing.notify',
        organizationId: org,
        'payload.kind': 'campaign_start_failed',
        'payload.code': 'PRICE_INCREASED',
      } as never),
    ).toBe(1);
    // The user reviews and resumes: that approves the new cost and the campaign starts.
    expect(await as('o6p', org, () => resumeCampaign(deps, c.id))).toEqual({ status: 'launching' });
    await drain();
    expect((await as('o6p', org, () => getCampaign(deps, c.id))).status).not.toBe('paused');
  });

  it(
    'template category change pauses the campaign; resume re-prices and re-checks consent (TPL-008)',
    async () => {
      const { org, numberId, templateId, ids } = await readyOrg('o7', { rupees: 500 });
      for (let i = 0; i < 30; i++) {
        await contact('o7', org, `+9198765${String(20000 + i)}`, {
          name: `C${i}`,
          scopes: i < 10 ? ['utility', 'marketing'] : ['utility'],
        });
      }
      deps.batchSize = 10;
      const c = await as('o7', org, () =>
        createCampaign(deps, {
          name: 'reclassified',
          numberId,
          templateId,
          audience: { tags: ['vip'] },
          variableMapping: mapping,
        }),
      );
      await as('o7', org, () => launchCampaign(deps, c.id, { mode: 'now' }));
      await runOne(); // launch
      expect((await wallet(org)).reserved).toBe(600n); // 30 × 20 paise
      const tpl = await runWithContext(systemTenantContext('t', org, 't'), () =>
        wa.Template.findOne({ organizationId: org }).lean(),
      );
      const body = Buffer.from(
        JSON.stringify(
          metaTemplateCategoryPayload({
            wabaId: ids.wabaId,
            providerTemplateId: tpl!.providerTemplateId!,
            previous: 'utility',
            next: 'marketing',
          }),
        ),
      );
      const ing = await ingestMetaWebhook(waDeps, body, signMetaBody(body, APP_SECRET));
      // Process the category change before the first batch runs.
      await processWebhookEvent(waDeps, (ing as { eventId: string }).eventId);
      await drain();
      let v = await as('o7', org, () => getCampaign(deps, c.id));
      expect(v).toMatchObject({ status: 'paused', pauseReason: 'template_category_changed' });
      expect(await as('o7', org, () => resumeCampaign(deps, c.id))).toEqual({
        status: 'repricing',
      });
      await drain();
      v = await as('o7', org, () => getCampaign(deps, c.id));
      expect(v.status).toBe('financially_closed');
      // Only the 10 contacts with marketing consent were sent to, at the marketing price (100 paise).
      expect(v.report.states).toMatchObject({ delivered: 10, excluded: 20 });
      expect(await wallet(org)).toMatchObject({ available: 50_000n - 1000n, reserved: 0n });
      expect(await reconcileWallet(billing, org, 't')).toEqual([]);
      deps.batchSize = 50;
    },
    testTimeout(120_000),
  );

  it("a status webhook for another organization's message is parked, never applied (WA-008)", async () => {
    const a = await readyOrg('o8', { rupees: 500 });
    const b = await readyOrg('o9', { rupees: 500 });
    await contact('o8', a.org, '+919876543210', { name: 'A', scopes: ['utility'] });
    const c = await as('o8', a.org, () =>
      createCampaign(deps, {
        name: 'mine',
        numberId: a.numberId,
        templateId: a.templateId,
        audience: { tags: ['vip'] },
        variableMapping: mapping,
      }),
    );
    await as('o8', a.org, () => launchCampaign(deps, c.id, { mode: 'now' }));
    await runOne();
    await runOne(); // first batch: submitted
    const msg = (await runWithContext(systemTenantContext('t', a.org, 't'), () =>
      deps.campaigns.Message.findOne({ organizationId: a.org }).lean(),
    ))!;
    // Org B's number reports a status for org A's message.
    const forged = Buffer.from(
      JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [
          {
            changes: [
              {
                field: 'messages',
                value: {
                  metadata: { phone_number_id: b.ids.phoneNumberId },
                  statuses: [
                    {
                      id: msg.providerMessageId,
                      status: 'delivered',
                      timestamp: String(Math.floor(clock.getTime() / 1000)),
                      biz_opaque_callback_data: msg._id.toString(),
                      pricing: { billable: true, category: 'utility' },
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    );
    await ingestMetaWebhook(waDeps, forged, signMetaBody(forged, APP_SECRET));
    await runDueEvents(outbox, handlers(), () => clock, { limit: 200 });
    expect(
      await deps.campaigns.ParkedStatus.countDocuments({ organizationId: b.org }),
    ).toBeGreaterThanOrEqual(1);
    expect((await wallet(b.org)).available).toBe(50_000n);
    await drain();
    expect((await as('o8', a.org, () => getCampaign(deps, c.id))).report.states.delivered).toBe(1);
    expect(Types.ObjectId.isValid(msg._id.toString())).toBe(true);
  });
});

/** Regression tests for the 5f independent reviews (billing integrity 5f-B*, security 5f-S*). */
describe('5f review regressions', () => {
  const mk = (owner: string, o: { org: Types.ObjectId; numberId: string; templateId: string }) =>
    as(owner, o.org, () =>
      createCampaign(deps, {
        name: 'review',
        numberId: o.numberId,
        templateId: o.templateId,
        audience: { tags: ['vip'] },
        variableMapping: mapping,
      }),
    );
  const sysq = <T>(org: Types.ObjectId, fn: () => Promise<T>) =>
    runWithContext(systemTenantContext('t', org, 't'), fn);

  it('5f-B01: a retried launch reserves exactly the stored rows (stale rows of the attempt are dropped)', async () => {
    const o = await readyOrg('r1', { rupees: 500 });
    for (let i = 0; i < 3; i++)
      await contact('r1', o.org, `+9198765${30000 + i}`, { name: `C${i}`, scopes: ['utility'] });
    const c = await mk('r1', o);
    await as('r1', o.org, () => launchCampaign(deps, c.id, { mode: 'now' }));
    const camp = (await sysq(o.org, () =>
      deps.campaigns.Campaign.findOne({ organizationId: o.org }).lean(),
    ))!;
    // A row left by an earlier, crashed run of the same attempt (old price, contact since gone).
    await deps.campaigns.CampaignRecipient.collection.insertOne({
      organizationId: o.org,
      campaignId: camp._id,
      launchAttemptId: camp.launchAttemptId!,
      contactId: new Types.ObjectId(),
      recipient: { phoneE164: '+919876539999' },
      variables: ['x', 'y'],
      state: 'pending',
      line: {
        generation: 0,
        amountPaise: 999n,
        unitPriceMicroPaise: 0n,
        pricingVersionId: new Types.ObjectId(),
        category: 'utility',
        market: 'IN',
        status: 'held',
      },
      version: 0,
      createdAt: clock,
    });
    await runOne();
    expect((await wallet(o.org)).reserved).toBe(60n);
    expect(await sysq(o.org, () => campaignLineViolations(deps, o.org, camp._id))).toEqual([]);
    await drain();
    expect(await sysq(o.org, () => campaignLineViolations(deps, o.org, camp._id))).toEqual([]);
    expect(await reconcileWallet(billing, o.org, 't')).toEqual([]);
  });

  it('5f-B02/B05: cancel while a batch holds rows releases them after the lease; nothing stays held', async () => {
    const o = await readyOrg('r2', { rupees: 500 });
    for (let i = 0; i < 5; i++)
      await contact('r2', o.org, `+9198765${31000 + i}`, { name: `C${i}`, scopes: ['utility'] });
    const c = await mk('r2', o);
    await as('r2', o.org, () => launchCampaign(deps, c.id, { mode: 'now' }));
    await runOne(); // launch
    const camp = (await sysq(o.org, () =>
      deps.campaigns.Campaign.findOne({ organizationId: o.org }).lean(),
    ))!;
    // A runner elsewhere holds three rows with a live lease.
    const rows = await sysq(o.org, () =>
      deps.campaigns.CampaignRecipient.find({ organizationId: o.org, state: 'pending' })
        .limit(3)
        .lean(),
    );
    await deps.campaigns.CampaignRecipient.collection.updateMany(
      { _id: { $in: rows.map((r) => r._id) } },
      {
        $set: {
          state: 'dispatching',
          dispatchLeaseId: 'other-runner',
          dispatchLeaseUntil: new Date(clock.getTime() + 120_000),
        },
      },
    );
    await as('r2', o.org, () => cancelCampaign(deps, c.id));
    await drain();
    expect((await as('r2', o.org, () => getCampaign(deps, c.id))).status).toBe('cancelled');
    expect((await wallet(o.org)).reserved).toBe(60n); // the 3 held rows
    clock = new Date(clock.getTime() + 121_000); // lease expired (the other runner died)
    await runCampaignMaintenance(deps);
    await drain();
    expect((await as('r2', o.org, () => getCampaign(deps, c.id))).status).toBe(
      'financially_closed',
    );
    expect(await wallet(o.org)).toMatchObject({ available: 50_000n, reserved: 0n });
    expect(await sysq(o.org, () => campaignLineViolations(deps, o.org, camp._id))).toEqual([]);
  });

  it('5f-B04/B08: a billable delivery after a failure is charged once (late); the report shows ledger charges', async () => {
    const o = await readyOrg('r3', { rupees: 500 });
    await contact('r3', o.org, '+919876540131', { name: 'Late', scopes: ['utility'] }); // fails after sent
    const c = await mk('r3', o);
    await as('r3', o.org, () => launchCampaign(deps, c.id, { mode: 'now' }));
    await drain();
    expect((await wallet(o.org)).available).toBe(50_000n);
    const msg = (await sysq(o.org, () =>
      deps.campaigns.Message.findOne({ organizationId: o.org }).lean(),
    ))!;
    const ids = mockProvisionNumber(o.org.toString());
    const body = Buffer.from(
      JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [
          {
            changes: [
              {
                field: 'messages',
                value: {
                  metadata: { phone_number_id: ids.phoneNumberId },
                  statuses: [
                    {
                      id: msg.providerMessageId,
                      status: 'delivered',
                      timestamp: String(Math.floor(clock.getTime() / 1000) + 5),
                      pricing: { billable: true, category: 'marketing' },
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    );
    for (let i = 0; i < 2; i++)
      await ingestMetaWebhook(waDeps, body, signMetaBody(body, APP_SECRET));
    await drain();
    expect((await wallet(o.org)).available).toBe(50_000n - 100n); // marketing price, once
    const v = await as('r3', o.org, () => getCampaign(deps, c.id));
    expect(v.report.money?.chargedPaise).toBe('100');
    expect(v.report.states.delivered).toBe(1);
    expect(await reconcileWallet(billing, o.org, 't')).toEqual([]);
  });

  it('5f-S01/S05/S09: approval re-checked at launch; approver ≠ creator; custom fields must exist', async () => {
    const o = await readyOrg('r4', { rupees: 500 });
    await addMember(o.org, 'r4', 'adm4', 'organization_admin');
    await core.Organization.updateOne(
      { _id: o.org },
      { $set: { 'settings.campaignApprovalRequired': true } },
    );
    await contact('r4', o.org, '+919876543210', { name: 'A', scopes: ['utility'] });
    const c = await as('adm4', o.org, () =>
      createCampaign(deps, {
        name: 'mine',
        numberId: o.numberId,
        templateId: o.templateId,
        audience: { tags: ['vip'] },
        variableMapping: mapping,
      }),
    );
    expect(
      await code(
        as('adm4', o.org, () =>
          updateCampaign(deps, c.id, {
            name: 'mine',
            variableMapping: [{ source: 'custom', key: 'constructor' }],
          }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
    await as('adm4', o.org, () => submitForApproval(deps, c.id));
    expect(await code(as('adm4', o.org, () => decideCampaign(deps, c.id, { approve: true })))).toBe(
      'FORBIDDEN',
    );
    await as('r4', o.org, () => decideCampaign(deps, c.id, { approve: true }));
    await as('adm4', o.org, () => launchCampaign(deps, c.id, { mode: 'now' }));
    // The approval disappears before the launch job runs (e.g. edited and re-submitted).
    await deps.campaigns.Campaign.collection.updateOne(
      { _id: new Types.ObjectId(c.id) },
      { $set: { 'approval.state': 'rejected' } },
    );
    await drain();
    const v = await as('r4', o.org, () => getCampaign(deps, c.id));
    expect(v.status).not.toBe('running');
    expect(v.lastLaunchError?.code).toBe('NOT_APPROVED');
    expect((await wallet(o.org)).reserved).toBe(0n);
  });

  it('5f-S02: erasing a contact removes its phone number and variables from campaign records', async () => {
    const o = await readyOrg('r5', { rupees: 500 });
    const contactId = await contact('r5', o.org, '+919876543210', {
      name: 'Gone',
      scopes: ['utility'],
    });
    const c = await mk('r5', o);
    await as('r5', o.org, () => launchCampaign(deps, c.id, { mode: 'now' }));
    await drain();
    await as('r5', o.org, () => eraseContact(contacts, { contactId }));
    await drain();
    const r = (await sysq(o.org, () =>
      deps.campaigns.CampaignRecipient.findOne({ organizationId: o.org }).lean(),
    ))!;
    const m = (await sysq(o.org, () =>
      deps.campaigns.Message.findOne({ organizationId: o.org }).lean(),
    ))!;
    expect(r.recipient.phoneE164).toBe('erased');
    expect(r.variables).toEqual([]);
    expect(m.recipient.phoneE164).toBe('erased');
    expect(m.params).toEqual([]);
  });
});

/** 5g integration tests: inbound messages, conversations, replies, templates, assignment, realtime. Synthetic data only. */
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
import { expireReservationLines } from '../billing/reservations';
import { reconcileWallet } from '../billing/reconcile';
import { balancesOf, type BillingDeps } from '../billing/wallet';
import { createCampaignDeps } from '../campaigns/factory';
import { registerContactModels } from '../contacts/models';
import { createContact, eraseContact, recordOptIn, type ContactsDeps } from '../contacts/service';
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
import { createInboxDeps } from './factory';
import {
  addNote,
  assignConversation,
  eventsSince,
  getConversation,
  listConversations,
  runSingleSend,
  sendReply,
  sendTemplate,
  setConversationStatus,
  templateOptions,
  type InboxDeps,
} from './service';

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
let clock: Date;
const APP_SECRET = 'test-meta-app-secret-5g-not-real';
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
  const tokenKey = 'inbox-5g-token-key-'.padEnd(40, 'k');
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
  createJobHandlers({ wa: waDeps, tenancy, billing, campaigns: deps.c, inbox: deps });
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
      name: 'order_update_5g',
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

describe('inbox (INBOX-001…009, MSG-001/006/009, BILL-029)', () => {
  it('inbound → conversation; reply in the window is reserved, sent and charged at the service price', async () => {
    const { org, ids } = await readyOrg('o1');
    await inbound(ids, '919876543210', 'Is the blue one in stock?');
    const list = await as('o1', org, () => listConversations(deps, {}));
    expect(list.conversations).toHaveLength(1);
    expect(list.conversations[0]).toMatchObject({
      preview: 'Is the blue one in stock?',
      unread: 1,
      windowOpen: true,
      contactName: 'Test User',
    });
    const id = list.conversations[0]!.id;
    const conv = await as('o1', org, () => getConversation(deps, id));
    expect(conv.send).toMatchObject({ blocker: null, replyEstimatePaise: '10' });
    expect((await as('o1', org, () => listConversations(deps, {}))).conversations[0]!.unread).toBe(
      0,
    );
    const k = key();
    await as('o1', org, () =>
      sendReply(deps, { conversationId: id, text: 'Yes, M and L.', clientRequestKey: k }),
    );
    // Double click (MSG-007): one message, one reservation.
    expect(
      (
        await as('o1', org, () =>
          sendReply(deps, { conversationId: id, text: 'Yes, M and L.', clientRequestKey: k }),
        )
      ).duplicate,
    ).toBe(true);
    await drain();
    const after = await as('o1', org, () => getConversation(deps, id));
    expect(after.messages.map((m) => [m.direction, m.status])).toEqual([
      ['in', 'received'],
      ['out', 'delivered'],
    ]);
    expect((await wallet(org)).available).toBe(50_000n - 10n);
    expect(await reconcileWallet(billing, org, 't')).toEqual([]);
  });

  it('closed window allows only consented templates (MSG-001, §4.1); opt-out blocks templates but not replies in a window (BR-007)', async () => {
    const { org, ids, templateId } = await readyOrg('o2');
    await inbound(ids, '919876543211', 'Hello');
    const id = (await as('o2', org, () => listConversations(deps, {}))).conversations[0]!.id;
    const conv = await as('o2', org, () => getConversation(deps, id));
    clock = new Date(clock.getTime() + 25 * 3600_000);
    expect(
      await code(
        as('o2', org, () =>
          sendReply(deps, { conversationId: id, text: 'Late reply', clientRequestKey: key() }),
        ),
      ),
    ).toBe('OUTSIDE_SERVICE_WINDOW');
    let opts = await as('o2', org, () => templateOptions(deps, conv.contact!.id));
    expect(opts.templates[0]).toMatchObject({
      allowed: false,
      reason: 'No utility consent recorded',
    });
    await as('o2', org, () =>
      recordOptIn(contacts, {
        contactId: conv.contact!.id,
        data: { scopes: ['utility'], source: 'manual', evidenceNote: 'Asked by phone' },
      }),
    );
    opts = await as('o2', org, () => templateOptions(deps, conv.contact!.id));
    expect(opts.templates[0]).toMatchObject({ allowed: true, pricePaise: '20' });
    await as('o2', org, () =>
      sendTemplate(deps, {
        contactId: conv.contact!.id,
        templateId,
        params: ['Asha'],
        clientRequestKey: key(),
      }),
    );
    await drain();
    expect((await wallet(org)).available).toBe(50_000n - 20n);
    // STOP opens a new window and opts out: replies allowed, templates not.
    await inbound(ids, '919876543211', 'STOP');
    expect((await as('o2', org, () => getConversation(deps, id))).contact!.optedOut).toBe(true);
    await as('o2', org, () =>
      sendReply(deps, {
        conversationId: id,
        text: 'Done, you are unsubscribed.',
        clientRequestKey: key(),
      }),
    );
    expect(
      await code(
        as('o2', org, () =>
          sendTemplate(deps, {
            contactId: conv.contact!.id,
            templateId,
            params: ['Asha'],
            clientRequestKey: key(),
          }),
        ),
      ),
    ).toBe('CONTACT_OPTED_OUT');
  });

  it('assignment by role, notes, resolve; a new inbound reopens (INBOX-004/005/009)', async () => {
    const { org, ids } = await readyOrg('o3');
    await addMember(org, 'o3', 'sup3', 'support_agent');
    await addMember(org, 'o3', 'mkt3', 'marketer');
    await inbound(ids, '919876543212', 'Need help');
    const id = (await as('sup3', org, () => listConversations(deps, {}))).conversations[0]!.id;
    expect(await code(as('mkt3', org, () => listConversations(deps, {})))).toBe('FORBIDDEN');
    await as('sup3', org, () =>
      assignConversation(deps, { conversationId: id, assigneeId: 'sup3' }),
    );
    expect(
      await code(
        as('sup3', org, () => assignConversation(deps, { conversationId: id, assigneeId: 'o3' })),
      ),
    ).toBe('FORBIDDEN');
    expect(
      await code(
        as('o3', org, () => assignConversation(deps, { conversationId: id, assigneeId: 'mkt3' })),
      ),
    ).toBe('VALIDATION_FAILED');
    expect(
      (await as('sup3', org, () => listConversations(deps, { assignee: 'me' }))).conversations,
    ).toHaveLength(1);
    await as('sup3', org, () => addNote(deps, { conversationId: id, body: 'Prefers COD' }));
    await as('sup3', org, () =>
      setConversationStatus(deps, { conversationId: id, status: 'resolved' }),
    );
    expect(
      (await as('sup3', org, () => listConversations(deps, { status: 'resolved' }))).conversations,
    ).toHaveLength(1);
    await inbound(ids, '919876543212', 'One more thing');
    const v = await as('sup3', org, () => getConversation(deps, id));
    expect(v.status).toBe('open');
    expect(v.notes.map((n) => n.body)).toEqual(['Prefers COD']);
    expect(v.messages).toHaveLength(2);
  });

  it('BSUID-only senders become contacts; identities merge when the phone appears (CRM-016)', async () => {
    const { org, ids } = await readyOrg('o4');
    const p = metaInboundTextPayload({
      wabaId: ids.wabaId,
      phoneNumberId: ids.phoneNumberId,
      from: '919876543213',
      id: 'wamid.BS1',
      text: 'hi',
      at: clock,
    }) as {
      entry: {
        changes: {
          value: { messages: Record<string, unknown>[]; contacts: Record<string, unknown>[] };
        }[];
      }[];
    };
    const v = p.entry[0]!.changes[0]!.value;
    delete v.messages[0]!.from;
    v.messages[0]!.from_user_id = 'BSUID.abc123';
    v.contacts[0] = { user_id: 'BSUID.abc123', profile: { name: 'No Phone' } };
    const b1 = Buffer.from(JSON.stringify(p));
    await ingestMetaWebhook(waDeps, b1, signMetaBody(b1, APP_SECRET));
    await drain();
    let list = await as('o4', org, () => listConversations(deps, {}));
    expect(list.conversations[0]).toMatchObject({ contactLabel: 'WhatsApp user ID only' });
    // Later the same person writes with both identifiers.
    v.messages[0]!.id = 'wamid.BS2';
    v.messages[0]!.from = '919876543213';
    v.contacts[0] = {
      wa_id: '919876543213',
      user_id: 'BSUID.abc123',
      profile: { name: 'No Phone' },
    };
    const b2 = Buffer.from(JSON.stringify(p));
    await ingestMetaWebhook(waDeps, b2, signMetaBody(b2, APP_SECRET));
    await drain();
    list = await as('o4', org, () => listConversations(deps, {}));
    expect(list.conversations).toHaveLength(1);
    expect(list.conversations[0]!.contactLabel).toBe('+919876543213');
    expect(
      await runWithContext(systemTenantContext('t', org, 't'), () =>
        contacts.contacts.Contact.countDocuments({ organizationId: org }),
      ),
    ).toBe(1);
  });

  it('failed and ambiguous sends: released, or held as unknown until the status arrives (MSG-005)', async () => {
    const { org, ids } = await readyOrg('o5');
    await inbound(ids, '919876540026', 'hi'); // undeliverable scenario
    await inbound(ids, '919876540408', 'hi'); // ambiguous scenario
    const convs = (await as('o5', org, () => listConversations(deps, {}))).conversations;
    for (const c of convs)
      await as('o5', org, () =>
        sendReply(deps, { conversationId: c.id, text: 'Hello!', clientRequestKey: key() }),
      );
    await drain();
    const byLabel = async (end: string) => {
      const c = convs.find((x) => x.contactLabel.endsWith(end))!;
      return (await as('o5', org, () => getConversation(deps, c.id))).messages.find(
        (m) => m.direction === 'out',
      )!;
    };
    expect((await byLabel('0026')).status).toBe('failed');
    expect((await byLabel('0408')).status).toBe('delivered'); // correlated by callback data
    expect(await wallet(org)).toMatchObject({ available: 50_000n - 10n, reserved: 0n });
    expect(await reconcileWallet(billing, org, 't')).toEqual([]);
  });

  it('MSG-009 from the contact profile; support only for contacts in conversations; tenant isolation of reads and events', async () => {
    const a = await readyOrg('o6');
    const b = await readyOrg('o7');
    await addMember(a.org, 'o6', 'sup6', 'support_agent');
    await addMember(a.org, 'o6', 'mkt6', 'marketer');
    const { contactId } = await as('o6', a.org, async () => {
      const { createContact } = await import('../contacts/service');
      return createContact(contacts, { phone: '+919876543299', name: 'Profile' });
    });
    await as('o6', a.org, () =>
      recordOptIn(contacts, {
        contactId,
        data: { scopes: ['utility'], source: 'manual', evidenceNote: 'Form' },
      }),
    );
    expect(await code(as('sup6', a.org, () => templateOptions(deps, contactId)))).toBe('FORBIDDEN');
    await as('mkt6', a.org, () =>
      sendTemplate(deps, {
        contactId,
        templateId: a.templateId,
        params: ['P'],
        clientRequestKey: key(),
      }),
    );
    await drain();
    const conv = (await as('o6', a.org, () => listConversations(deps, {}))).conversations[0]!;
    expect(conv.windowOpen).toBe(false);
    expect(
      (await as('sup6', a.org, () => templateOptions(deps, contactId))).templates[0]!.allowed,
    ).toBe(true);
    expect(await code(as('o7', b.org, () => getConversation(deps, conv.id)))).toBe('NOT_FOUND');
    expect(await as('o7', b.org, () => eventsSince(deps, null))).toEqual([]);
    expect(
      (await as('o6', a.org, () => eventsSince(deps, '000000000000000000000000'))).length,
    ).toBeGreaterThan(0);
  });
});

/** Regression tests for the 5g independent reviews (billing integrity 5g-B*, security 5g-S*). */
describe('5g review regressions', () => {
  const sysq = <T>(org: Types.ObjectId, fn: () => Promise<T>) =>
    runWithContext(systemTenantContext('t', org, 't'), fn);
  const admin: RequestContext = {
    actor: {
      kind: 'platform_admin',
      userId: 'super-1',
      sessionId: 'adm',
      mfaVerified: true,
      reauthAt: new Date('2026-12-03T10:00:00Z'),
    },
    correlationId: 'adm',
  };

  it('5g-B01/B02: plan prices apply to replies; a retried template send stays one message', async () => {
    const { org, ids, templateId } = await readyOrg('r1');
    const { id: pv } = await runWithContext(admin, () =>
      createPricingVersion(billing, {
        scope: { kind: 'plan', refId: 'standard' },
        effectiveFrom: '2026-12-01T00:00:00Z',
        rates: [
          {
            category: 'service',
            market: 'IN',
            sourceCurrency: 'INR',
            sourceAmount: '0.50',
            fxRate: '1',
          },
          {
            category: 'utility',
            market: 'IN',
            sourceCurrency: 'INR',
            sourceAmount: '0.30',
            fxRate: '1',
          },
        ],
        markup: { type: 'bps', bps: 0 },
        synthetic: true,
      }),
    );
    // D-066: effective now, so the urgent exception applies; a second admin verifies it.
    const admin2: RequestContext = {
      ...admin,
      actor: {
        ...(admin.actor as Extract<RequestContext['actor'], { kind: 'platform_admin' }>),
        userId: 'super-2',
      },
    };
    await runWithContext(admin2, () =>
      verifyPricingVersion(billing, {
        id: pv,
        changeReason: 'Plan price for this scenario',
        urgentReason: 'Test: immediate provider-imposed change',
      }),
    );
    await inbound(ids, '919876543230', 'hi');
    const id = (await as('r1', org, () => listConversations(deps, {}))).conversations[0]!.id;
    await as('r1', org, () =>
      sendReply(deps, { conversationId: id, text: 'Hello', clientRequestKey: key() }),
    );
    await drain();
    expect((await wallet(org)).available).toBe(50_000n - 50n);
    // Template to a contact with no inbound yet, then the customer writes, then a retry.
    const { contactId } = await as('r1', org, () =>
      createContact(contacts, { phone: '+919876543231', name: 'Retry' }),
    );
    await as('r1', org, () =>
      recordOptIn(contacts, {
        contactId,
        data: { scopes: ['utility'], source: 'manual', evidenceNote: 'Form' },
      }),
    );
    const k = key();
    await as('r1', org, () =>
      sendTemplate(deps, { contactId, templateId, params: ['A'], clientRequestKey: k }),
    );
    await inbound(ids, '919876543231', 'thanks');
    const again = await as('r1', org, () =>
      sendTemplate(deps, { contactId, templateId, params: ['A'], clientRequestKey: k }),
    );
    expect(again.duplicate).toBe(true);
    expect(
      await sysq(org, () =>
        deps.c.campaigns.Message.countDocuments({
          organizationId: org,
          contactId: new Types.ObjectId(contactId),
          direction: 'out',
        }),
      ),
    ).toBe(1);
  });

  it('5g-B05/B06: throttled sends release before dead-lettering; expired unknown sends are escalated, funds held (CR-009)', async () => {
    const { org, ids } = await readyOrg('r2');
    await inbound(ids, '919876540429', 'hi'); // throttling scenario
    const id = (await as('r2', org, () => listConversations(deps, {}))).conversations[0]!.id;
    const { messageId } = await as('r2', org, () =>
      sendReply(deps, { conversationId: id, text: 'Hello', clientRequestKey: key() }),
    );
    await runSingleSend(deps, org, messageId, 't', 7);
    const m = (await sysq(org, () =>
      deps.c.campaigns.Message.findOne({
        _id: new Types.ObjectId(messageId),
        organizationId: org,
      }).lean(),
    ))!;
    expect(m.status).toBe('failed');
    expect((await wallet(org)).reserved).toBe(0n);
    // An unknown outcome whose window expires.
    await inbound(ids, '919876543240', 'hi');
    const id2 = (await as('r2', org, () => listConversations(deps, {}))).conversations.find((c) =>
      c.contactLabel.endsWith('3240'),
    )!.id;
    const sent = await as('r2', org, () =>
      sendReply(deps, { conversationId: id2, text: 'Hello', clientRequestKey: key() }),
    );
    const m2 = (await sysq(org, () =>
      deps.c.campaigns.Message.findOne({
        _id: new Types.ObjectId(sent.messageId),
        organizationId: org,
      }).lean(),
    ))!;
    await deps.c.campaigns.Message.collection.updateOne(
      { _id: m2._id },
      { $set: { status: 'unknown' } },
    );
    await billingModels.Reservation.collection.updateOne(
      { _id: m2.billing!.reservationId! },
      {
        $set: {
          'line.status': 'pending_reconciliation',
          'line.deadlineAt': new Date(clock.getTime() - 1000),
          pendingReconciliationPaise: 10n,
        },
      },
    );
    const before = await wallet(org);
    // CR-009 (D-070): the window ending never releases the funds; the line is escalated.
    expect(await expireReservationLines(billing)).toEqual({ released: 0, escalated: 1 });
    expect(await expireReservationLines(billing)).toEqual({ released: 0, escalated: 0 }); // once
    const m3 = (await sysq(org, () =>
      deps.c.campaigns.Message.findOne({
        _id: new Types.ObjectId(sent.messageId),
        organizationId: org,
      }).lean(),
    ))!;
    expect(m3.status).toBe('unknown');
    expect((await wallet(org)).reserved).toBe(before.reserved);
    const line = await sysq(org, () =>
      billingModels.Reservation.findOne({
        _id: m2.billing!.reservationId!,
        organizationId: org,
      }).lean(),
    );
    expect(line?.line?.status).toBe('pending_reconciliation');
    expect(line?.line?.escalatedAt).toBeInstanceOf(Date);
    const cases = await billingModels.ReconciliationCase.collection
      .find({ kind: 'unknown_outcome_escalated', organizationId: org })
      .toArray();
    expect(cases).toHaveLength(1);
    expect(cases[0]?.status).toBe('open');

    // 6c-F4: a held line whose send was attempted (no provider answer) is escalated, not
    // released; one never attempted is released as before.
    // Inbound first (it drains the queue); the replies below are never dispatched.
    await inbound(ids, '919876543251', 'hi');
    await inbound(ids, '919876543252', 'hi');
    const sendTo = async (phone: string) => {
      const cid = (await as('r2', org, () => listConversations(deps, {}))).conversations.find((c) =>
        c.contactLabel.endsWith(phone.slice(-4)),
      )!.id;
      const r = await as('r2', org, () =>
        sendReply(deps, { conversationId: cid, text: 'Hello', clientRequestKey: key() }),
      );
      return (await sysq(org, () =>
        deps.c.campaigns.Message.findOne({
          _id: new Types.ObjectId(r.messageId),
          organizationId: org,
        }).lean(),
      ))!;
    };
    const tried = await sendTo('919876543251');
    const never = await sendTo('919876543252');
    // Both lines held and due; only `tried` reached the provider call.
    for (const [m, attempted] of [
      [tried, true],
      [never, false],
    ] as const) {
      await deps.c.campaigns.Message.collection.updateOne(
        { _id: m._id },
        attempted
          ? { $set: { status: 'queued', 'dispatch.attemptAt': clock } }
          : { $set: { status: 'queued' }, $unset: { 'dispatch.attemptAt': '' } },
      );
      const line = await sysq(org, () =>
        billingModels.Reservation.findOne({
          _id: m.billing!.reservationId!,
          organizationId: org,
        }).lean(),
      );
      expect(line?.line?.status).toBe('held');
      await billingModels.Reservation.collection.updateOne(
        { _id: m.billing!.reservationId! },
        { $set: { 'line.deadlineAt': new Date(clock.getTime() - 1000) } },
      );
    }
    expect(await expireReservationLines(billing)).toEqual({ released: 1, escalated: 1 });
    const t2 = (await sysq(org, () =>
      deps.c.campaigns.Message.findOne({ _id: tried._id, organizationId: org }).lean(),
    ))!;
    expect(t2.status).toBe('unknown');
    const tl = await sysq(org, () =>
      billingModels.Reservation.findOne({
        _id: tried.billing!.reservationId!,
        organizationId: org,
      }).lean(),
    );
    expect(tl?.line?.status).toBe('pending_reconciliation');
    expect(tl?.line?.escalatedAt).toBeInstanceOf(Date);
    expect(tl?.pendingReconciliationPaise).toBe(tl?.line?.amountPaise);
  });

  it('5g-S01: erasure removes inbox texts, notes, previews and the WhatsApp user ID', async () => {
    const { org, ids } = await readyOrg('r3');
    await inbound(ids, '919876543250', 'My address is 12 MG Road', {
      from_user_id: 'BSUID.erase1',
    });
    const conv = (await as('r3', org, () => listConversations(deps, {}))).conversations[0]!;
    await as('r3', org, () =>
      sendReply(deps, { conversationId: conv.id, text: 'Noted, thanks', clientRequestKey: key() }),
    );
    await as('r3', org, () =>
      addNote(deps, { conversationId: conv.id, body: 'Lives near the station' }),
    );
    await drain();
    const v = await as('r3', org, () => getConversation(deps, conv.id));
    await as('r3', org, () => eraseContact(contacts, { contactId: v.contact!.id }));
    await drain();
    const msgs = await sysq(org, () =>
      deps.c.campaigns.Message.find({ organizationId: org }).lean(),
    );
    expect(msgs.every((m) => m.body === undefined && m.recipient.bsuid === undefined)).toBe(true);
    expect(
      await sysq(org, () => deps.inbox.InboxNote.countDocuments({ organizationId: org })),
    ).toBe(0);
    const cv = await sysq(org, () =>
      deps.inbox.Conversation.findOne({ organizationId: org }).lean(),
    );
    expect(cv!.lastPreview).toBeUndefined();
    const ct = await sysq(org, () =>
      contacts.contacts.Contact.findOne({ organizationId: org }).lean(),
    );
    expect(ct!.bsuid).toBeUndefined();
  });

  it('5g-S02/S03/S08: a phone already owned by another contact never poisons the webhook; STOP still applies; strict self-assign', async () => {
    const { org, ids, templateId } = await readyOrg('r4');
    await addMember(org, 'r4', 'supA', 'support_agent');
    await addMember(org, 'r4', 'supB', 'support_agent');
    const { contactId: y } = await as('r4', org, () =>
      createContact(contacts, { phone: '+919876543260', name: 'Imported' }),
    );
    // BSUID-only first message creates X.
    const p = metaInboundTextPayload({
      wabaId: ids.wabaId,
      phoneNumberId: ids.phoneNumberId,
      from: '919876543260',
      id: 'wamid.C1',
      text: 'hello',
      at: clock,
    }) as {
      entry: {
        changes: {
          value: { messages: Record<string, unknown>[]; contacts: Record<string, unknown>[] };
        }[];
      }[];
    };
    const val = p.entry[0]!.changes[0]!.value;
    delete val.messages[0]!.from;
    val.messages[0]!.from_user_id = 'BSUID.twin';
    val.contacts[0] = { user_id: 'BSUID.twin', profile: { name: 'Twin' } };
    let b = Buffer.from(JSON.stringify(p));
    await ingestMetaWebhook(waDeps, b, signMetaBody(b, APP_SECRET));
    await drain();
    // Templates are refused for the BSUID-only contact (5g-S03).
    const x = (await as('r4', org, () => listConversations(deps, {}))).conversations[0]!;
    const xv = await as('r4', org, () => getConversation(deps, x.id));
    expect(
      await code(
        as('r4', org, () =>
          sendTemplate(deps, {
            contactId: xv.contact!.id,
            templateId,
            params: ['A'],
            clientRequestKey: key(),
          }),
        ),
      ),
    ).toBe('CONSENT_MISSING');
    // Now both identifiers arrive with STOP: no merge into the phone owner, no failure, opt-out applied.
    val.messages[0]!.id = 'wamid.C2';
    val.messages[0]!.from = '919876543260';
    (val.messages[0]!.text as { body: string }).body = 'STOP';
    val.contacts[0] = { wa_id: '919876543260', user_id: 'BSUID.twin', profile: { name: 'Twin' } };
    b = Buffer.from(JSON.stringify(p));
    await ingestMetaWebhook(waDeps, b, signMetaBody(b, APP_SECRET));
    await drain();
    const ev = await wa.WebhookEvent.findOne({ source: 'meta' }).sort({ receivedAt: -1 }).lean();
    expect(ev!.status).toBe('processed');
    const yDoc = await sysq(org, () =>
      contacts.contacts.Contact.findOne({ _id: new Types.ObjectId(y), organizationId: org }).lean(),
    );
    expect(yDoc!.consent.marketing).toBe('opted_out');
    // Strict self-assignment (5g-S08).
    await as('supA', org, () =>
      assignConversation(deps, { conversationId: x.id, assigneeId: 'supA' }),
    );
    expect(
      await code(
        as('supB', org, () =>
          assignConversation(deps, { conversationId: x.id, assigneeId: 'supB' }),
        ),
      ),
    ).toBe('FORBIDDEN');
    expect(
      await code(
        as('supB', org, () => assignConversation(deps, { conversationId: x.id, assigneeId: null })),
      ),
    ).toBe('FORBIDDEN');
  });
});

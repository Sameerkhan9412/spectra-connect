/** 5e integration tests: wallet, ledger, pricing, payments (mock), subscriptions, refunds, disputes. Synthetic data only. */
import { createDbConnection, trusted } from '@spectra/database';
import { clearCollections, startTestReplSet, testTimeout } from '@spectra/database/testing';
import {
  MockPaymentsProvider,
  PaymentsProviderError,
  razorpayEventBody,
  signRazorpayBody,
  type ProviderPayment,
} from '@spectra/payments';
import type { AppError } from '@spectra/shared-types';
import { randomBytes } from 'node:crypto';
import { Types, type Connection } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../authz/roles';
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
import { registerWhatsAppModels } from '../whatsapp/models';
import { mockPaymentEmitter, mongoMockPaymentStore, simulateMockCheckout } from './mock';
import { registerBillingModels, type BillingModels } from './models';
import {
  confirmCheckout,
  createRechargeOrder,
  createSubscriptionOrder,
  creditFromPayment,
  getPaymentOrder,
  ingestPaymentWebhook,
  orderSweepDelay,
  sweepPaymentOrders,
} from './payments';
import {
  createPricingVersion,
  resolvePrice,
  seedSyntheticPricing,
  verifyPricingVersion,
} from './pricing';
import { dispatchPriceChangeNotices, upcomingPriceChanges } from './price-notice';
import { reconcileWallet } from './reconcile';
import { decideRefund, requestRefund, submitRefund, sweepSubmittedRefunds } from './refunds';
import {
  applyLineOutcome,
  expireReservationLines,
  lateSettleInTxn,
  reserveSingleInTxn,
  reverseSettlementInTxn,
} from './reservations';
import { cancelSubscription, getSubscription, runSubscriptionRenewals } from './subscriptions';
import {
  exportLedgerCsv,
  getWalletSummary,
  listLedger,
  listPayments,
  setLowBalanceThreshold,
} from './views';
import { balancesOf, moneyTxn, type BillingDeps } from './wallet';
import { monitorRefunds } from './refund-monitor';
import { registerAdminModels } from '../admin/models';
import { decideMoneyDecision, requestMoneyDecision } from '../admin/money-decisions';
import { listCases, replayDeadJob, updateCase, type AdminDeps } from '../admin/service';

let stop: () => Promise<void>;
let conn: Connection;
let core: CoreModels;
let billing: BillingModels;
let outbox: OutboxModel;
let tenancy: TenancyDeps;
let deps: BillingDeps;
let mock: MockPaymentsProvider;
let clock: Date;
const WEBHOOK_SECRET = 'whsec_test_5e_not_real_000000';
const box = createSecretBox({ id: 't1', key: randomBytes(32) });

beforeAll(async () => {
  const rs = await startTestReplSet();
  stop = rs.stop;
  conn = await createDbConnection(rs.uri, { autoIndex: true });
  core = registerCoreModels(conn);
  billing = registerBillingModels(conn);
  const wa = registerWhatsAppModels(conn);
  outbox = registerOutboxModel(conn);
  await conn.syncIndexes();
  const now = () => clock;
  tenancy = {
    conn,
    models: core,
    now,
    tokenKey: 'billing-5e-token-key-'.padEnd(40, 'k'),
    onAccessReduced: () => Promise.resolve(),
  };
  mock = new MockPaymentsProvider(
    mongoMockPaymentStore(billing.MockPaymentState),
    mockPaymentEmitter(outbox, now, 0),
    now,
  );
  deps = {
    conn,
    core,
    billing,
    outbox,
    webhooks: wa.WebhookEvent,
    payments: mock,
    box,
    now,
    config: {
      gstRateBps: 1800, // PLACEHOLDER rate for tests (NEEDS LEGAL REVIEW)
      rechargeMinPaise: 50_000n,
      rechargeMaxPaise: 10_000_000n,
      planPricePaise: 199_900n,
      allowSyntheticPricing: true,
      production: false,
      webhookSecret: WEBHOOK_SECRET,
    },
  };
  onCrossTenantAccess(() => undefined);
});

afterAll(async () => {
  await conn?.close();
  await stop?.();
});

beforeEach(async () => {
  clock = new Date('2026-12-03T10:00:00Z');
  await clearCollections(conn);
});

const handlers = () => createJobHandlers({ wa: { contacts: {} } as never, tenancy, billing: deps });
async function drain() {
  for (let i = 0; i < 30; i++) {
    const r = await runDueEvents(outbox, handlers(), () => clock);
    if (r.ran === 0) return;
  }
  throw new Error('outbox did not drain');
}

const ctxFor = (
  userId: string,
  tenant?: RequestContext['tenant'],
  extra: { mfa?: boolean; reauth?: boolean } = {},
): RequestContext => ({
  actor: {
    kind: 'user',
    userId,
    sessionId: `s-${userId}`,
    emailVerified: true,
    mfaVerified: extra.mfa ?? true,
    ...((extra.reauth ?? true) ? { reauthAt: clock } : {}),
  },
  ...(tenant ? { tenant } : {}),
  correlationId: 't',
});

async function as<T>(
  userId: string,
  orgId: Types.ObjectId,
  fn: () => Promise<T>,
  extra: { mfa?: boolean; reauth?: boolean } = {},
) {
  const r = await resolveTenant(tenancy, userId, orgId.toString(), 't');
  if (!r) throw new Error(`no membership for ${userId}`);
  return runWithContext(ctxFor(userId, r.tenant, extra), fn);
}

const admin = (reauth = true, userId = 'super-1'): RequestContext => ({
  actor: {
    kind: 'platform_admin',
    userId,
    sessionId: 'adm',
    mfaVerified: true,
    ...(reauth ? { reauthAt: clock } : {}),
  },
  correlationId: 'adm',
});

/** D-066: tests that need a version effective now use the urgent exception (second admin). */
const NOW = {
  changeReason: 'Test rate update for this scenario',
  urgentReason: 'Test: immediate provider-imposed change',
};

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

const key = () => `k${randomBytes(8).toString('hex')}`;
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: AppError) => e.code,
  );

async function wallet(orgId: Types.ObjectId) {
  return balancesOf(
    (await runWithContext(systemTenantContext('test', orgId, 't'), () =>
      billing.Wallet.findOne({ organizationId: orgId }).lean(),
    ))!,
  );
}
async function ledger(orgId: Types.ObjectId) {
  return runWithContext(systemTenantContext('test', orgId, 't'), () =>
    billing.LedgerEntry.find({ organizationId: orgId }).sort({ seq: 1 }).lean(),
  );
}

/** Recharges `rupees` through the mock checkout and the signed webhook path. */
async function recharge(owner: string, orgId: Types.ObjectId, rupees: number) {
  const { order } = await as(owner, orgId, () =>
    createRechargeOrder(deps, { creditAmountPaise: String(rupees * 100), clientRequestKey: key() }),
  );
  await as(owner, orgId, () =>
    simulateMockCheckout(deps, { orderId: order.id, outcome: 'success' }),
  );
  await drain();
  return order;
}

async function seedPricing() {
  await seedSyntheticPricing(deps, { actor: { kind: 'system', job: 'seed' }, correlationId: 't' });
}

describe('recharge (BILL-011/012, SM-005)', () => {
  it('credits exactly the credit amount once, after a signed webhook; GST is separate', async () => {
    const org = await newOrg('own1');
    const { order, checkout } = await as('own1', org, () =>
      createRechargeOrder(deps, { creditAmountPaise: '50000', clientRequestKey: 'req-0001' }),
    );
    expect(order).toMatchObject({
      creditAmountPaise: '50000',
      taxAmountPaise: '9000',
      totalPaise: '59000',
      status: 'created',
    });
    expect(checkout?.kind).toBe('mock');
    // Same request key → same order (FS-44); different amount with the same key → refused.
    const again = await as('own1', org, () =>
      createRechargeOrder(deps, { creditAmountPaise: '50000', clientRequestKey: 'req-0001' }),
    );
    expect(again.order.id).toBe(order.id);
    expect(
      await code(
        as('own1', org, () =>
          createRechargeOrder(deps, { creditAmountPaise: '60000', clientRequestKey: 'req-0001' }),
        ),
      ),
    ).toBe('IDEMPOTENCY_KEY_REUSED');
    // Nothing is credited before capture.
    expect((await wallet(org)).available).toBe(0n);
    await as('own1', org, () =>
      simulateMockCheckout(deps, { orderId: order.id, outcome: 'success' }),
    );
    await drain();
    expect((await wallet(org)).available).toBe(50_000n);
    const entries = await ledger(org);
    expect(entries.map((e) => e.type)).toEqual(['RECHARGE_CREDIT']);
    expect((await as('own1', org, () => getPaymentOrder(deps, order.id))).status).toBe('credited');
    expect(await reconcileWallet(deps, org, 't')).toEqual([]);
  });

  it('limits: minimum, maximum, roles, MFA and tenant isolation', async () => {
    const org = await newOrg('own2');
    const other = await newOrg('own3');
    await addMember(org, 'own2', 'mkt2', 'marketer');
    await addMember(org, 'own2', 'bil2', 'billing_manager');
    expect(
      await code(
        as('own2', org, () =>
          createRechargeOrder(deps, { creditAmountPaise: '49999', clientRequestKey: key() }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
    expect(
      await code(
        as('own2', org, () =>
          createRechargeOrder(deps, { creditAmountPaise: '10000001', clientRequestKey: key() }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
    expect(
      await code(
        as('mkt2', org, () =>
          createRechargeOrder(deps, { creditAmountPaise: '50000', clientRequestKey: key() }),
        ),
      ),
    ).toBe('FORBIDDEN');
    expect(
      await code(
        as(
          'bil2',
          org,
          () => createRechargeOrder(deps, { creditAmountPaise: '50000', clientRequestKey: key() }),
          { mfa: false },
        ),
      ),
    ).toBe('MFA_REQUIRED');
    const { order } = await as('bil2', org, () =>
      createRechargeOrder(deps, { creditAmountPaise: '50000', clientRequestKey: key() }),
    );
    expect(await code(as('own3', other, () => getPaymentOrder(deps, order.id)))).toBe('NOT_FOUND');
    expect(
      await code(
        as('own3', other, () =>
          simulateMockCheckout(deps, { orderId: order.id, outcome: 'success' }),
        ),
      ),
    ).toBe('NOT_FOUND');
  });

  it('duplicate, concurrent and replayed triggers credit at most once (TEST-004)', async () => {
    const org = await newOrg('own4');
    const { order } = await as('own4', org, () =>
      createRechargeOrder(deps, { creditAmountPaise: '100000', clientRequestKey: key() }),
    );
    const { providerPaymentId } = await as('own4', org, () =>
      simulateMockCheckout(deps, { orderId: order.id, outcome: 'success' }),
    );
    const p = await mock.fetchPayment(providerPaymentId);
    // Webhooks (2 events), API polling, the checkout hint and 10 parallel direct calls, all at once.
    await Promise.all([
      drain(),
      as('own4', org, () => getPaymentOrder(deps, order.id)),
      as('own4', org, () => confirmCheckout(deps, { orderId: order.id, providerPaymentId })),
      ...Array.from({ length: 10 }, () => creditFromPayment(deps, p, 'api', 't')),
    ]);
    // The same event body replayed with a new event ID (provider retry with new ID).
    const body = Buffer.from(
      razorpayEventBody(
        'payment.captured',
        {
          payment: {
            id: p.providerPaymentId,
            amount: 118000,
            currency: 'INR',
            status: 'captured',
            order_id: p.providerOrderId,
          },
        },
        1,
      ),
    );
    expect(
      (
        await ingestPaymentWebhook(
          deps,
          body,
          signRazorpayBody(body, WEBHOOK_SECRET),
          'evt_replay_1',
        )
      ).status,
    ).toBe('accepted');
    expect(
      (
        await ingestPaymentWebhook(
          deps,
          body,
          signRazorpayBody(body, WEBHOOK_SECRET),
          'evt_replay_1',
        )
      ).status,
    ).toBe('duplicate');
    await drain();
    expect((await ledger(org)).filter((e) => e.type === 'RECHARGE_CREDIT')).toHaveLength(1);
    expect((await wallet(org)).available).toBe(100_000n);
  });

  it('webhook ingress refuses bad signatures, oversized bodies and bad event IDs', async () => {
    const body = Buffer.from('{"event":"payment.captured","payload":{}}');
    expect(await ingestPaymentWebhook(deps, body, 'f'.repeat(64), 'evt_000001')).toEqual({
      status: 'rejected',
      reason: 'signature',
    });
    expect(
      await ingestPaymentWebhook(deps, body, signRazorpayBody(body, 'other'), 'evt_000001'),
    ).toEqual({ status: 'rejected', reason: 'signature' });
    expect(
      await ingestPaymentWebhook(deps, body, signRazorpayBody(body, WEBHOOK_SECRET), 'bad id'),
    ).toEqual({ status: 'rejected', reason: 'event_id' });
    const big = Buffer.alloc(1024 * 1024 + 1, 32);
    expect(
      await ingestPaymentWebhook(deps, big, signRazorpayBody(big, WEBHOOK_SECRET), 'evt_000002'),
    ).toEqual({ status: 'rejected', reason: 'too_large' });
  });

  it('a capture without a webhook is credited by result-page polling or the sweeper', async () => {
    const org = await newOrg('own5');
    const a = await as('own5', org, () =>
      createRechargeOrder(deps, { creditAmountPaise: '50000', clientRequestKey: key() }),
    );
    await as('own5', org, () =>
      simulateMockCheckout(deps, { orderId: a.order.id, outcome: 'success_silent' }),
    );
    await drain();
    expect((await wallet(org)).available).toBe(0n);
    expect((await as('own5', org, () => getPaymentOrder(deps, a.order.id))).status).toBe(
      'credited',
    );

    const b = await as('own5', org, () =>
      createRechargeOrder(deps, { creditAmountPaise: '70000', clientRequestKey: key() }),
    );
    await as('own5', org, () =>
      simulateMockCheckout(deps, { orderId: b.order.id, outcome: 'success_silent' }),
    );
    expect((await wallet(org)).available).toBe(50_000n); // nobody polled order b
    clock = new Date(clock.getTime() + 6 * 60_000);
    expect((await sweepPaymentOrders(deps)).checked).toBeGreaterThanOrEqual(1);
    expect((await wallet(org)).available).toBe(120_000n);
  });

  it('6d-B01: a payment first reported failed and later captured credits once and is refundable', async () => {
    const org = await newOrg('own6b1');
    const a = await as('own6b1', org, () =>
      createRechargeOrder(deps, { creditAmountPaise: '50000', clientRequestKey: key() }),
    );
    await as('own6b1', org, () =>
      simulateMockCheckout(deps, { orderId: a.order.id, outcome: 'failure' }),
    );
    await drain();
    expect((await as('own6b1', org, () => getPaymentOrder(deps, a.order.id))).status).toBe(
      'attempted',
    );
    // Late authorization: the provider now reports the same payment captured.
    await conn
      .collection('mock_payment_state')
      .updateOne(
        { kind: 'payment', 'data.status': 'failed' },
        { $set: { 'data.status': 'captured' } },
      );
    clock = new Date(clock.getTime() + 6 * 60_000);
    await sweepPaymentOrders(deps);
    await sweepPaymentOrders(deps); // a second pass changes nothing
    expect((await wallet(org)).available).toBe(50_000n);
    const pay = (await as('own6b1', org, () => listPayments(deps))).orders[0]!.payments[0]!;
    expect(pay.status).toBe('captured');
    expect((await ledger(org)).map((e) => e.type)).toEqual(['RECHARGE_CREDIT']);
    const r = await as('own6b1', org, () =>
      requestRefund(deps, {
        paymentId: pay.id,
        amountPaise: '10000',
        reason: 'Late capture refund',
      }),
    );
    expect(r.walletPaise).toBe('10000');
    expect(await reconcileWallet(deps, org, 't')).toEqual([]);
  });

  it('failed payments, amount mismatches and unknown orders never credit; they open cases', async () => {
    const org = await newOrg('own6');
    const a = await as('own6', org, () =>
      createRechargeOrder(deps, { creditAmountPaise: '50000', clientRequestKey: key() }),
    );
    await as('own6', org, () =>
      simulateMockCheckout(deps, { orderId: a.order.id, outcome: 'failure' }),
    );
    await drain();
    expect((await as('own6', org, () => getPaymentOrder(deps, a.order.id))).status).toBe(
      'attempted',
    );
    const order = await runWithContext(systemTenantContext('t', org, 't'), () =>
      billing.PaymentOrder.findOne({
        _id: new Types.ObjectId(a.order.id),
        organizationId: org,
      }).lean(),
    );
    const wrong: ProviderPayment = {
      providerPaymentId: 'pay_wrongamount1',
      providerOrderId: order!.providerOrderId!,
      amountPaise: 100n,
      currency: 'INR',
      status: 'captured',
      amountRefundedPaise: 0n,
    };
    expect(await creditFromPayment(deps, wrong, 'webhook', 't')).toBe('mismatch');
    expect(
      await creditFromPayment(
        deps,
        { ...wrong, providerPaymentId: 'pay_x2', providerOrderId: 'order_unknown1' },
        'webhook',
        't',
      ),
    ).toBe('unknown_order');
    expect((await wallet(org)).available).toBe(0n);
    expect((await billing.ReconciliationCase.find().lean()).map((c) => c.kind).sort()).toEqual([
      'amount_mismatch',
      'unknown_order',
    ]);
  });
});

describe('outstanding rule, reservations and settlement (BR-001/029, BILL-013/014/016, SM-003)', () => {
  it(
    '50 parallel reservations never overdraw the wallet (BR-001)',
    async () => {
      await seedPricing();
      const org = await newOrg('own7');
      // 5e-B13: ₹20 per message and ₹500 in the wallet → exactly 25 of the 50 parallel sends fit.
      const { id } = await runWithContext(admin(), () =>
        createPricingVersion(deps, {
          scope: { kind: 'org', refId: org.toString() },
          effectiveFrom: '2026-12-01T00:00:00Z',
          rates: [
            {
              category: 'marketing',
              market: 'IN',
              sourceCurrency: 'INR',
              sourceAmount: '20',
              fxRate: '1',
            },
          ],
          markup: { type: 'bps', bps: 0 },
          synthetic: true,
        }),
      );
      await runWithContext(admin(true, 'super-2'), () =>
        verifyPricingVersion(deps, { id, ...NOW }),
      );
      await recharge('own7', org, 500);
      const ctx = systemTenantContext('test-send', org, 't');
      const before = await wallet(org);
      const results = await Promise.allSettled(
        Array.from({ length: 50 }, (_, i) =>
          runWithContext(ctx, () =>
            moneyTxn({ conn }, (s) =>
              reserveSingleInTxn(deps, s, ctx, {
                organizationId: org,
                ref: { kind: 'test', id: String(i) },
                category: 'marketing',
                market: 'IN',
                idempotencyKey: `p${i}`,
              }),
            ),
          ),
        ),
      );
      const ok = results.filter((r) => r.status === 'fulfilled').length;
      const after = await wallet(org);
      expect(after.available >= 0n).toBe(true);
      expect(BigInt(ok) * 2000n).toBe(before.available - after.available);
      expect(ok).toBe(25);
      expect(after.available).toBe(0n);
      for (const r of results)
        if (r.status === 'rejected') expect((r.reason as AppError).code).toBe('INSUFFICIENT_FUNDS');
      expect(await reconcileWallet(deps, org, 't')).toEqual([]);
    },
    testTimeout(60_000),
  );

  it('release, settle (with provider category), late settle, reversal and the outstanding rule', async () => {
    await seedPricing();
    const org = await newOrg('own8');
    await recharge('own8', org, 500);
    const ctx = systemTenantContext('test-send', org, 't');
    const reserve = (id: string, category = 'utility') =>
      runWithContext(ctx, () =>
        moneyTxn({ conn }, (s) =>
          reserveSingleInTxn(deps, s, ctx, {
            organizationId: org,
            ref: { kind: 'test', id },
            category,
            market: 'IN',
            idempotencyKey: id,
          }),
        ),
      );
    const a = await reserve('a'); // utility ₹0.20 = 20 paise
    const b = await reserve('b');
    const c = await reserve('c');
    expect((await wallet(org)).reserved).toBe(60n);
    // Release (terminal non-billable), twice → once.
    expect(
      await runWithContext(ctx, () =>
        applyLineOutcome(deps, org, a.reservationId, { kind: 'release', reason: 'failed' }),
      ),
    ).toBe(true);
    expect(
      await runWithContext(ctx, () =>
        applyLineOutcome(deps, org, a.reservationId, { kind: 'release', reason: 'failed' }),
      ),
    ).toBe(false);
    // Settle at a different provider category (BR-025): marketing 100 paise vs the 20 reserved.
    await runWithContext(ctx, () =>
      applyLineOutcome(deps, org, b.reservationId, {
        kind: 'settle',
        messageId: 'm-b',
        providerCategory: 'marketing',
      }),
    );
    // Unknown outcome, then a billable event settles it.
    await runWithContext(ctx, () =>
      applyLineOutcome(deps, org, c.reservationId, { kind: 'pending_reconciliation' }),
    );
    await runWithContext(ctx, () =>
      applyLineOutcome(deps, org, c.reservationId, { kind: 'settle', messageId: 'm-c' }),
    );
    // Late billable event after a release: charged once (same key as a settlement).
    await runWithContext(ctx, () =>
      moneyTxn({ conn }, (s) => lateSettleInTxn(deps, s, ctx, org, a.reservationId, 'm-a')),
    );
    await expect(
      runWithContext(ctx, () =>
        moneyTxn({ conn }, (s) => lateSettleInTxn(deps, s, ctx, org, a.reservationId, 'm-a')),
      ),
    ).rejects.toThrow();
    // Provider-confirmed non-billability → compensating entry.
    await runWithContext(ctx, () =>
      moneyTxn({ conn }, (s) => reverseSettlementInTxn(deps, s, ctx, org, b.reservationId, 'm-b')),
    );
    const w = await wallet(org);
    expect(w).toEqual({
      available: 50_000n - 20n - 20n,
      reserved: 0n,
      refundPending: 0n,
      dispute: 0n,
      outstanding: 0n,
    });
    expect((await ledger(org)).map((e) => e.type)).toEqual([
      'RECHARGE_CREDIT',
      'RESERVE',
      'RESERVE',
      'RESERVE',
      'RELEASE',
      'SETTLE',
      'SETTLE',
      'SETTLE',
      'SETTLEMENT_REVERSAL',
    ]);
    expect(await reconcileWallet(deps, org, 't')).toEqual([]);
  });

  it('a settlement above the balance becomes owed, blocks reservations, and the next credit clears it first', async () => {
    await seedPricing();
    const org = await newOrg('own9');
    // Org-scoped synthetic prices make the numbers small: marketing ₹400, utility ₹0.20.
    const { id } = await runWithContext(admin(), () =>
      createPricingVersion(deps, {
        scope: { kind: 'org', refId: org.toString() },
        effectiveFrom: '2026-12-01T00:00:00Z',
        rates: [
          {
            category: 'marketing',
            market: 'IN',
            sourceCurrency: 'INR',
            sourceAmount: '400',
            fxRate: '1',
          },
          {
            category: 'utility',
            market: 'IN',
            sourceCurrency: 'INR',
            sourceAmount: '0.20',
            fxRate: '1',
          },
        ],
        markup: { type: 'bps', bps: 0 },
        synthetic: true,
      }),
    );
    await runWithContext(admin(true, 'super-2'), () => verifyPricingVersion(deps, { id, ...NOW }));
    await recharge('own9', org, 500);
    const ctx = systemTenantContext('test-send', org, 't');
    const reserve = (k: string, category: string) =>
      runWithContext(ctx, () =>
        moneyTxn({ conn }, (s) =>
          reserveSingleInTxn(deps, s, ctx, {
            organizationId: org,
            ref: { kind: 'test', id: k },
            category,
            market: 'IN',
            idempotencyKey: k,
          }),
        ),
      );
    const x = await reserve('x', 'utility'); // 20
    await reserve('m', 'marketing'); // 40,000 → available 9,980
    // Provider bills x as marketing (BR-025): 40,000 − 20 reserved = 39,980 extra; 9,980 from available, 30,000 owed.
    await runWithContext(ctx, () =>
      applyLineOutcome(deps, org, x.reservationId, {
        kind: 'settle',
        messageId: 'mx',
        providerCategory: 'marketing',
      }),
    );
    expect(await wallet(org)).toMatchObject({
      available: 0n,
      reserved: 40_000n,
      outstanding: 30_000n,
    });
    expect(await code(reserve('y', 'utility'))).toBe('OUTSTANDING_BALANCE');
    await recharge('own9', org, 500);
    expect(await wallet(org)).toMatchObject({ available: 20_000n, outstanding: 0n });
    const types = (await ledger(org)).map((e) => e.type);
    expect(types.slice(-2)).toEqual(['RECHARGE_CREDIT', 'OUTSTANDING_SETTLED']);
    expect(await reconcileWallet(deps, org, 't')).toEqual([]);
  });

  it('the ledger is insert-only and reconciliation detects tampering', async () => {
    const org = await newOrg('own10');
    await recharge('own10', org, 500);
    await expect(
      runWithContext(systemTenantContext('t', org, 't'), () =>
        billing.LedgerEntry.updateOne({ organizationId: org }, { $set: { reason: 'x' } }),
      ),
    ).rejects.toThrow(/insert-only/);
    await conn
      .collection('wallets')
      .updateOne({ organizationId: org }, { $set: { available: 1n } });
    expect(await reconcileWallet(deps, org, 't')).toContain('I2 available');
    expect(await billing.ReconciliationCase.countDocuments({ kind: 'wallet_invariant' })).toBe(1);
  });
});

describe('pricing versions (BILL-022/023/025)', () => {
  const draft = (over: Record<string, unknown> = {}) => ({
    scope: { kind: 'global' },
    effectiveFrom: '2026-12-01T00:00:00Z',
    rates: [
      {
        category: 'marketing',
        market: 'IN',
        sourceCurrency: 'INR',
        sourceAmount: '0.50',
        fxRate: '1',
      },
    ],
    markup: { type: 'bps', bps: 1000 },
    sourceUrl: 'https://developers.facebook.com/docs/whatsapp/pricing',
    retrievedAt: '2026-12-02T00:00:00Z',
    ...over,
  });

  it('platform admins only; verify needs re-auth and an official source; org scope wins', async () => {
    const org = await newOrg('own11');
    expect(await code(as('own11', org, () => createPricingVersion(deps, draft())))).toBe(
      'FORBIDDEN',
    );
    const { id } = await runWithContext(admin(), () => createPricingVersion(deps, draft()));
    expect(await code(runWithContext(admin(false), () => verifyPricingVersion(deps, { id })))).toBe(
      'REAUTH_REQUIRED',
    );
    // Unofficial or non-https sources are refused when the version is created (5e-S08).
    for (const sourceUrl of [
      'https://example.com/prices',
      'javascript:alert(1)',
      'http://developers.facebook.com/x',
    ]) {
      expect(
        await code(
          runWithContext(admin(), () =>
            createPricingVersion(deps, draft({ sourceUrl, effectiveFrom: '2026-11-01T00:00:00Z' })),
          ),
        ),
      ).toBe('VALIDATION_FAILED');
    }
    await runWithContext(admin(true, 'super-2'), () => verifyPricingVersion(deps, { id, ...NOW }));
    const g = await resolvePrice(deps, {
      organizationId: org,
      category: 'marketing',
      market: 'IN',
      at: clock,
    });
    expect(g.pricePaise).toBe(55n); // 50 paise + 10 % → 55
    const o = await runWithContext(admin(), () =>
      createPricingVersion(
        deps,
        draft({
          scope: { kind: 'org', refId: org.toString() },
          markup: { type: 'fixed', paise: '1' },
        }),
      ),
    );
    await runWithContext(admin(true, 'super-2'), () =>
      verifyPricingVersion(deps, { id: o.id, ...NOW }),
    );
    expect(
      (
        await resolvePrice(deps, {
          organizationId: org,
          category: 'marketing',
          market: 'IN',
          at: clock,
        })
      ).pricePaise,
    ).toBe(51n);
    // 6a-B05: a start date already passed is recorded as such in the verification audit.
    const audit = await core.PlatformAuditLog.findOne({
      action: 'pricing.version_verified',
      'target.id': o.id,
    } as never).lean();
    expect(audit?.diff).toMatchObject({
      effectiveFrom: '2026-12-01T00:00:00.000Z',
      effectiveFromPassed: true,
    });
    // Immutable once verified: a verified version cannot be verified (changed) again.
    expect(await code(runWithContext(admin(), () => verifyPricingVersion(deps, { id })))).toBe(
      'NOT_FOUND',
    );
  });

  it('6a1-B01/B05: notices cover OTHER-market fallbacks and removed rates; superseded versions notify nobody', async () => {
    const org = await newOrg('own-pc3');
    const scope = { kind: 'org', refId: org.toString() };
    const rate = (category: string, market: string, amount: string) => ({
      category,
      market,
      sourceCurrency: 'INR',
      sourceAmount: amount,
      fxRate: '1',
    });
    const base = await runWithContext(admin(), () =>
      createPricingVersion(
        deps,
        draft({
          scope,
          effectiveFrom: '2026-12-01T00:00:00Z',
          rates: [
            rate('marketing', 'IN', '0.50'),
            rate('marketing', 'OTHER', '1.00'),
            rate('utility', 'IN', '0.20'),
          ],
        }),
      ),
    );
    await runWithContext(admin(true, 'super-2'), () =>
      verifyPricingVersion(deps, { id: base.id, ...NOW }),
    );
    // The new version drops the IN marketing row (falls back to OTHER) and utility entirely.
    const next = await runWithContext(admin(), () =>
      createPricingVersion(
        deps,
        draft({
          scope,
          effectiveFrom: '2026-12-12T00:00:00Z',
          rates: [rate('marketing', 'OTHER', '1.00')],
        }),
      ),
    );
    await runWithContext(admin(), () =>
      verifyPricingVersion(deps, { id: next.id, changeReason: 'Simplified to one rate' }),
    );
    expect(await dispatchPriceChangeNotices(deps, next.id, 't')).toEqual({ notified: 1 });
    const n = await runWithContext(systemTenantContext('test', org, 't'), () =>
      billing.PriceChangeNotice.findOne({
        organizationId: org,
        pricingVersionId: next.id,
      } as never).lean(),
    );
    expect(n!.rows).toEqual([
      { category: 'marketing', market: 'IN', currentPaise: '55', newPaise: '110' },
      { category: 'utility', market: 'IN', currentPaise: '22' },
    ]);
    // 6a1-B05: the base version is superseded by `next` once that applies: no notice for it.
    const saved = clock;
    clock = new Date('2026-12-12T00:00:01Z');
    try {
      expect(await dispatchPriceChangeNotices(deps, base.id, 't')).toEqual({ notified: 0 });
    } finally {
      clock = saved;
    }
  });

  it('D-066: price changes need a reason and 7 days notice (urgent exception by a second admin); affected orgs are told; no retroactive prices', async () => {
    const orgA = await newOrg('own-pc1');
    const orgB = await newOrg('own-pc2');
    // Live global pricing to start from (first version: no notice needed).
    const base = await runWithContext(admin(), () => createPricingVersion(deps, draft()));
    expect(
      await runWithContext(admin(), () => verifyPricingVersion(deps, { id: base.id })),
    ).toMatchObject({ verified: true, noticeFrom: null });
    // orgB has its own price for marketing: a global change does not affect it.
    const ob = await runWithContext(admin(), () =>
      createPricingVersion(
        deps,
        draft({
          scope: { kind: 'org', refId: orgB.toString() },
          effectiveFrom: '2026-12-01T00:00:00Z',
        }),
      ),
    );
    await runWithContext(admin(true, 'super-2'), () =>
      verifyPricingVersion(deps, { id: ob.id, ...NOW }),
    );
    const at = (d: string) => new Date(d);
    const priceA = (t: Date) =>
      resolvePrice(deps, { organizationId: orgA, category: 'marketing', market: 'IN', at: t });
    const before = (await priceA(clock)).pricePaise;

    // Inside the notice period without an exception: refused, with the earliest allowed date.
    const soon = await runWithContext(admin(), () =>
      createPricingVersion(deps, draft({ effectiveFrom: '2026-12-06T10:00:00Z' })),
    );
    expect(
      await code(runWithContext(admin(), () => verifyPricingVersion(deps, { id: soon.id }))),
    ).toBe('VALIDATION_FAILED'); // no reason
    expect(
      await code(
        runWithContext(admin(), () =>
          verifyPricingVersion(deps, { id: soon.id, changeReason: 'Meta raised marketing rates' }),
        ),
      ),
    ).toBe('CONFLICT');
    // The urgent exception cannot be used by the person who created the draft.
    expect(
      await code(
        runWithContext(admin(), () =>
          verifyPricingVersion(deps, {
            id: soon.id,
            changeReason: 'Meta raised marketing rates',
            urgentReason: 'Provider change effective in three days',
          }),
        ),
      ),
    ).toBe('FORBIDDEN');

    // Standard notice: effective 8 days ahead.
    const later = await runWithContext(admin(), () =>
      createPricingVersion(
        deps,
        draft({
          effectiveFrom: '2026-12-11T10:00:00Z',
          rates: [
            {
              category: 'marketing',
              market: 'IN',
              sourceCurrency: 'INR',
              sourceAmount: '0.90',
              fxRate: '1',
            },
          ],
        }),
      ),
    );
    const v = await runWithContext(admin(), () =>
      verifyPricingVersion(deps, { id: later.id, changeReason: 'Meta raised marketing rates' }),
    );
    expect(v).toMatchObject({ verified: true, urgent: false });
    expect(
      await outbox.countDocuments({
        type: 'pricing.notice',
        dedupKey: `pricing-notice:${later.id}`,
      }),
    ).toBe(1);
    expect(await dispatchPriceChangeNotices(deps, later.id, 't')).toEqual({ notified: 1 });
    expect(await dispatchPriceChangeNotices(deps, later.id, 't')).toEqual({ notified: 0 });
    const notices = await runWithContext(systemTenantContext('test', orgA, 't'), () =>
      billing.PriceChangeNotice.find({ organizationId: orgA } as never).lean(),
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      reason: 'Meta raised marketing rates',
      urgent: false,
      rows: [
        { category: 'marketing', market: 'IN', currentPaise: before.toString(), newPaise: '99' },
      ],
    });
    expect(
      await runWithContext(systemTenantContext('test', orgB, 't'), () =>
        billing.PriceChangeNotice.countDocuments({ organizationId: orgB } as never),
      ),
    ).toBe(0);
    const ev = await outbox
      .find({
        type: 'notify.dispatch',
        organizationId: orgA,
        'payload.kind': 'price_change',
      } as never)
      .lean();
    expect(ev).toHaveLength(1);
    expect((ev[0]!.payload as { data: { rows: string } }).data.rows).toBe(
      `marketing:IN:${before.toString()}:99`,
    );
    // Dashboard announcement for the organization.
    const shown = await as('own-pc1', orgA, () => upcomingPriceChanges(deps));
    expect(shown).toHaveLength(1);
    // No retroactive pricing: the old price applies until the effective time.
    expect((await priceA(at('2026-12-11T09:59:59Z'))).pricePaise).toBe(before);
    expect((await priceA(at('2026-12-11T10:00:00Z'))).pricePaise).toBe(99n);
  });

  it('below-cost rows need a reason; synthetic versions are refused when the flag is off', async () => {
    const { id } = await runWithContext(admin(), () =>
      createPricingVersion(
        deps,
        draft({
          markup: { type: 'bps', bps: 0 },
          rates: [
            {
              category: 'utility',
              market: 'IN',
              sourceCurrency: 'USD',
              sourceAmount: '0.0099',
              fxRate: '84.5',
            },
          ],
        }),
      ),
    );
    // 0.0099 USD × 84.5 = 0.83655 rupees = 83.655 paise → price 84 paise, not below cost.
    await runWithContext(admin(true, 'super-2'), () => verifyPricingVersion(deps, { id, ...NOW }));
    const syn = await runWithContext(admin(), () =>
      createPricingVersion(deps, draft({ synthetic: true, effectiveFrom: '2026-10-01T00:00:00Z' })),
    );
    const off: BillingDeps = { ...deps, config: { ...deps.config, allowSyntheticPricing: false } };
    expect(
      await code(runWithContext(admin(), () => verifyPricingVersion(off, { id: syn.id }))),
    ).toBe('FORBIDDEN');
  });
});

describe('subscriptions (BILL-002/003, SM-004, ADR-009)', () => {
  it('pay → active; period end → past_due; grace → suspended; pay → active; cancel → ends at period end and blocks sending', async () => {
    await seedPricing();
    const org = await newOrg('own12');
    expect((await as('own12', org, () => getSubscription(deps))).status).toBe('pending_payment');
    const { order } = await as('own12', org, () =>
      createSubscriptionOrder(deps, { clientRequestKey: key() }),
    );
    expect(order).toMatchObject({ purpose: 'subscription', creditAmountPaise: '199900' });
    await as('own12', org, () =>
      simulateMockCheckout(deps, { orderId: order.id, outcome: 'success' }),
    );
    await drain();
    let sub = await as('own12', org, () => getSubscription(deps));
    expect(sub.status).toBe('active');
    expect(sub.currentPeriodEnd).toBe('2027-01-03T10:00:00.000Z');
    expect((await wallet(org)).available).toBe(0n); // BILL-004: never touches the wallet
    clock = new Date('2026-12-28T10:00:00Z');
    expect((await runSubscriptionRenewals(deps)).reminders).toBe(1);
    expect((await runSubscriptionRenewals(deps)).reminders).toBe(0);
    clock = new Date('2027-01-03T10:00:01Z');
    await runSubscriptionRenewals(deps);
    sub = await as('own12', org, () => getSubscription(deps));
    expect(sub).toMatchObject({ status: 'past_due', sendingAllowed: true });
    clock = new Date('2027-01-10T10:00:01Z');
    await runSubscriptionRenewals(deps);
    expect((await as('own12', org, () => getSubscription(deps))).status).toBe('suspended');
    const renew = await as('own12', org, () =>
      createSubscriptionOrder(deps, { clientRequestKey: key() }),
    );
    await as('own12', org, () =>
      simulateMockCheckout(deps, { orderId: renew.order.id, outcome: 'success' }),
    );
    await drain();
    sub = await as('own12', org, () => getSubscription(deps));
    expect(sub.status).toBe('active');
    expect(sub.currentPeriodStart).toBe(clock.toISOString());
    expect(await code(as('own12', org, () => cancelSubscription(deps), { reauth: false }))).toBe(
      'REAUTH_REQUIRED',
    );
    expect(await as('own12', org, () => cancelSubscription(deps))).toEqual({
      cancelled: true,
      effective: 'period_end',
    });
    clock = new Date('2027-02-11T10:00:00Z');
    await runSubscriptionRenewals(deps);
    const ctx = systemTenantContext('test-send', org, 't');
    expect(
      await code(
        runWithContext(ctx, () =>
          moneyTxn({ conn }, (s) =>
            reserveSingleInTxn(deps, s, ctx, {
              organizationId: org,
              ref: { kind: 't', id: '1' },
              category: 'utility',
              market: 'IN',
              idempotencyKey: 'c1',
            }),
          ),
        ),
      ),
    ).toBe('SUBSCRIPTION_INACTIVE');
  });
});

describe('refunds and disputes (BILL-019/021, SM-009)', () => {
  async function paidOrg(owner: string, rupees = 1000) {
    const org = await newOrg(owner);
    const order = await recharge(owner, org, rupees);
    const payment = (await runWithContext(systemTenantContext('t', org, 't'), () =>
      billing.Payment.findOne({ organizationId: org }).lean(),
    ))!;
    return { org, order, payment };
  }

  it('request (re-auth) → admin approval holds funds → provider refund → debit; tax refunded proportionally', async () => {
    const { org, payment } = await paidOrg('own13');
    const req = (amount: string, extra = {}) =>
      as(
        'own13',
        org,
        () =>
          requestRefund(deps, {
            paymentId: payment._id.toString(),
            amountPaise: amount,
            reason: 'Closing account',
          }),
        extra,
      );
    expect(await code(req('30000', { reauth: false }))).toBe('REAUTH_REQUIRED');
    expect(await code(req('100001'))).toBe('VALIDATION_FAILED');
    const r = await req('30000');
    expect(r).toMatchObject({ walletPaise: '30000', taxPaise: '5400', totalPaise: '35400' });
    expect(await code(req('1000'))).toBe('CONFLICT'); // one open refund per payment
    expect(
      await code(
        runWithContext(admin(false), () =>
          decideRefund(deps, { refundId: r.refundId, approve: true, reason: 'ok' }),
        ),
      ),
    ).toBe('REAUTH_REQUIRED');
    await runWithContext(admin(), () =>
      decideRefund(deps, { refundId: r.refundId, approve: true, reason: 'Policy U-04 ok' }),
    );
    expect(await wallet(org)).toMatchObject({ available: 70_000n, refundPending: 30_000n });
    await drain(); // submit → mock refund.processed → debit
    expect(await wallet(org)).toMatchObject({ available: 70_000n, refundPending: 0n });
    const p = (await as('own13', org, () => listPayments(deps))).orders[0]!.payments[0]!;
    expect(p).toMatchObject({ status: 'partially_refunded', refundedPaise: '35400' });
    expect((await ledger(org)).map((e) => e.type)).toEqual([
      'RECHARGE_CREDIT',
      'REFUND_HOLD',
      'REFUND_DEBIT',
    ]);
    expect(await reconcileWallet(deps, org, 't')).toEqual([]);
  });

  it('a refund the provider fails releases the hold', async () => {
    const { org, payment } = await paidOrg('own14');
    // Provider amount must end in 13 paise for the mock to fail: R=11 → tax floor(11×0.18)=1 → 12; R=79 → 79+14=93; R=94 → 94+16=110 ... choose R=96 → 96+17=113.
    const r = await as('own14', org, () =>
      requestRefund(deps, {
        paymentId: payment._id.toString(),
        amountPaise: '96',
        reason: 'Test refund',
      }),
    );
    expect(r.totalPaise).toBe('113');
    await runWithContext(admin(), () =>
      decideRefund(deps, { refundId: r.refundId, approve: true, reason: 'approved' }),
    );
    await drain();
    expect(await wallet(org)).toMatchObject({ available: 100_000n, refundPending: 0n });
    expect((await ledger(org)).map((e) => e.type)).toEqual([
      'RECHARGE_CREDIT',
      'REFUND_HOLD',
      'REFUND_HOLD_RELEASE',
    ]);
    expect((await as('own14', org, () => listPayments(deps))).orders[0]!.payments[0]!.status).toBe(
      'captured',
    );
  });

  it('6d: with no webhook (no tunnel), the refund sweeper finishes refunds from the provider record, once', async () => {
    for (const [owner, amount, outcome] of [
      ['own6d1', '30000', 'processed'],
      ['own6d2', '96', 'failed'], // provider amount 113 paise: the mock fails it
    ] as const) {
      const { org, payment } = await paidOrg(owner);
      const r = await as(owner, org, () =>
        requestRefund(deps, {
          paymentId: payment._id.toString(),
          amountPaise: amount,
          reason: 'Sweeper test',
        }),
      );
      await runWithContext(admin(), () =>
        decideRefund(deps, { refundId: r.refundId, approve: true, reason: 'approved' }),
      );
      // Submit directly; Razorpay's webhook never reaches us (no tunnel): drop it.
      await submitRefund(deps, org, r.refundId, 't', 1);
      await outbox.deleteMany({
        type: trusted({ $in: ['mock.payment_webhook', 'payments.refund_submit'] }) as never,
      });
      const held = await wallet(org);
      expect(held.refundPending).toBe(BigInt(amount));
      // Not yet due (checked 2 minutes after the last change).
      expect((await sweepSubmittedRefunds(deps)).checked).toBe(0);
      clock = new Date(Date.now() + 3 * 60_000);
      expect(await sweepSubmittedRefunds(deps)).toEqual({ checked: 1, finished: 1 });
      const after = await wallet(org);
      expect(after.refundPending).toBe(0n);
      expect(after.available).toBe(
        outcome === 'processed' ? held.available : held.available + BigInt(amount),
      );
      expect((await ledger(org)).map((e) => e.type)).toEqual([
        'RECHARGE_CREDIT',
        'REFUND_HOLD',
        outcome === 'processed' ? 'REFUND_DEBIT' : 'REFUND_HOLD_RELEASE',
      ]);
      // 6d-S03: the audit says the sweeper (not a webhook) finished it.
      const audit = await runWithContext(systemTenantContext('t', org, 't'), () =>
        core.AuditLog.findOne({
          organizationId: org,
          action: outcome === 'processed' ? 'billing.refund_processed' : 'billing.refund_failed',
        }).lean(),
      );
      expect(audit?.diff).toMatchObject({ via: 'sweeper' });
      // Finished refunds are never checked again; nothing moves twice.
      clock = new Date(clock.getTime() + 10 * 60_000);
      expect((await sweepSubmittedRefunds(deps)).checked).toBe(0);
      expect(await reconcileWallet(deps, org, 't')).toEqual([]);
      clock = new Date('2026-12-03T10:00:00Z');
    }
  });

  it('6d-B03/B07: a provider amount mismatch stops re-checks and keeps the hold; other providers are never swept', async () => {
    const { org, payment } = await paidOrg('own6b3');
    const r = await as('own6b3', org, () =>
      requestRefund(deps, {
        paymentId: payment._id.toString(),
        amountPaise: '30000',
        reason: 'Mismatch test',
      }),
    );
    await runWithContext(admin(), () =>
      decideRefund(deps, { refundId: r.refundId, approve: true, reason: 'approved' }),
    );
    await submitRefund(deps, org, r.refundId, 't', 1);
    await outbox.deleteMany({
      type: trusted({ $in: ['mock.payment_webhook', 'payments.refund_submit'] }) as never,
    });
    // B07: a sweeper running with another provider never touches these.
    const other = Object.create(deps.payments) as typeof deps.payments;
    Object.defineProperty(other, 'name', { value: 'razorpay-test' });
    clock = new Date(Date.now() + 3 * 60_000);
    expect((await sweepSubmittedRefunds({ ...deps, payments: other })).checked).toBe(0);
    expect((await sweepPaymentOrders({ ...deps, payments: other })).checked).toBe(0);
    // B03: the provider reports a different amount.
    const lying = Object.create(deps.payments) as typeof deps.payments;
    lying.fetchRefund = async (pid, rid) => {
      const real = await deps.payments.fetchRefund(pid, rid);
      return { ...real, amountPaise: real.amountPaise - 1n, status: 'processed' };
    };
    expect(await sweepSubmittedRefunds({ ...deps, payments: lying })).toEqual({
      checked: 1,
      finished: 0,
    });
    expect(
      await billing.ReconciliationCase.countDocuments({ kind: 'refund_amount_mismatch' }),
    ).toBe(1);
    expect((await wallet(org)).refundPending).toBe(30_000n); // held until an admin resolves it
    clock = new Date(clock.getTime() + 10 * 60_000);
    expect((await sweepSubmittedRefunds({ ...deps, payments: lying })).checked).toBe(0);
    expect(await reconcileWallet(deps, org, 't')).toEqual([]);
    clock = new Date('2026-12-03T10:00:00Z');
  });

  it('6d-B02: a refund that fails during a dispute leaves the payment refundable once the dispute is won', async () => {
    const { org, payment } = await paidOrg('own6b2');
    // Provider amount 113 paise: the mock fails this refund.
    const r = await as('own6b2', org, () =>
      requestRefund(deps, {
        paymentId: payment._id.toString(),
        amountPaise: '96',
        reason: 'Dispute test',
      }),
    );
    await runWithContext(admin(), () =>
      decideRefund(deps, { refundId: r.refundId, approve: true, reason: 'approved' }),
    );
    await mock.simulateDispute(
      payment.providerPaymentId,
      59_000n,
      'payment.dispute.created',
      'disp_6b2',
    );
    await drain(); // submit → dispute created → refund.failed
    const failed = await runWithContext(systemTenantContext('t', org, 't'), () =>
      billing.Refund.findOne({ _id: new Types.ObjectId(r.refundId), organizationId: org }).lean(),
    );
    expect(failed?.status).toBe('failed');
    await mock.simulateDispute(
      payment.providerPaymentId,
      59_000n,
      'payment.dispute.won',
      'disp_6b2',
    );
    await drain();
    const p = (await as('own6b2', org, () => listPayments(deps))).orders[0]!.payments[0]!;
    expect(p.status).toBe('captured');
    const again = await as('own6b2', org, () =>
      requestRefund(deps, { paymentId: p.id, amountPaise: '1000', reason: 'Refund after dispute' }),
    );
    expect(again.walletPaise).toBe('1000');
    expect(await reconcileWallet(deps, org, 't')).toEqual([]);
  });

  it('a refund made outside the platform debits its credit portion and opens a case', async () => {
    const { org, payment } = await paidOrg('own15');
    await mock.createRefund({
      providerPaymentId: payment.providerPaymentId,
      amountPaise: 11_800n,
      refundRef: 'dashboard-1',
    });
    await drain();
    expect((await wallet(org)).available).toBe(100_000n - 10_000n);
    expect((await ledger(org)).map((e) => e.type)).toEqual([
      'RECHARGE_CREDIT',
      'REFUND_DEBIT_EXTERNAL',
    ]);
    expect(await billing.ReconciliationCase.countDocuments({ kind: 'external_refund' })).toBe(1);
  });

  it('dispute created holds the credit portion; lost → chargeback; won → released', async () => {
    const one = await paidOrg('own16');
    await mock.simulateDispute(
      one.payment.providerPaymentId,
      59_000n,
      'payment.dispute.created',
      'disp_1',
    );
    await drain();
    expect(await wallet(one.org)).toMatchObject({ available: 50_000n, dispute: 50_000n });
    await mock.simulateDispute(
      one.payment.providerPaymentId,
      59_000n,
      'payment.dispute.lost',
      'disp_1',
    );
    await drain();
    expect(await wallet(one.org)).toMatchObject({
      available: 50_000n,
      dispute: 0n,
      outstanding: 0n,
    });
    const two = await paidOrg('own17');
    await mock.simulateDispute(
      two.payment.providerPaymentId,
      118_000n,
      'payment.dispute.created',
      'disp_2',
    );
    await mock.simulateDispute(
      two.payment.providerPaymentId,
      118_000n,
      'payment.dispute.created',
      'disp_2',
    ); // duplicate
    await drain();
    await mock.simulateDispute(
      two.payment.providerPaymentId,
      118_000n,
      'payment.dispute.won',
      'disp_2',
    );
    await drain();
    expect(await wallet(two.org)).toMatchObject({ available: 100_000n, dispute: 0n });
    expect((await ledger(two.org)).map((e) => e.type)).toEqual([
      'RECHARGE_CREDIT',
      'DISPUTE_HOLD',
      'DISPUTE_HOLD_RELEASE',
    ]);
    expect(await reconcileWallet(deps, one.org, 't')).toEqual([]);
  });
});

describe('wallet screens (BILL-017/018)', () => {
  it('summary by role, threshold alert once per crossing, ledger filters and CSV', async () => {
    await seedPricing();
    const org = await newOrg('own18');
    await addMember(org, 'own18', 'mkt18', 'marketer');
    await recharge('own18', org, 500);
    const mkt = await as('mkt18', org, () => getWalletSummary(deps));
    expect(mkt.recent).toEqual([]);
    expect(mkt.can).toMatchObject({ recharge: false, viewLedger: false });
    expect(mkt.prices?.synthetic).toBe(true);
    expect(await code(as('mkt18', org, () => listLedger(deps, {})))).toBe('FORBIDDEN');
    await as('own18', org, () => setLowBalanceThreshold(deps, { thresholdPaise: '49990' }));
    const ctx = systemTenantContext('test-send', org, 't');
    for (const id of ['a', 'b']) {
      await runWithContext(ctx, () =>
        moneyTxn({ conn }, (s) =>
          reserveSingleInTxn(deps, s, ctx, {
            organizationId: org,
            ref: { kind: 't', id },
            category: 'utility',
            market: 'IN',
            idempotencyKey: id,
          }),
        ),
      );
    }
    const alerts = await outbox.countDocuments({
      type: 'billing.notify',
      'payload.kind': 'low_balance',
    });
    expect(alerts).toBe(1);
    const page = await as('own18', org, () => listLedger(deps, { limit: 2 }));
    expect(page.entries.map((e) => e.label)).toEqual([
      'Reserved for sending',
      'Reserved for sending',
    ]);
    expect(page.nextBeforeSeq).toBe(2);
    const filtered = await as('own18', org, () => listLedger(deps, { type: 'RECHARGE_CREDIT' }));
    expect(filtered.entries).toHaveLength(1);
    const csv = await as('own18', org, () => exportLedgerCsv(deps, {}));
    expect(csv.split('\r\n')[1]).toMatch(/^1,.*,RECHARGE_CREDIT,Recharge,500\.00,500\.00,500\.00,/);
  });
});

/** Regression tests for the 5e independent reviews (billing integrity 5e-B*, security 5e-S*). */
describe('5e review regressions', () => {
  async function paid(owner: string) {
    const org = await newOrg(owner);
    const order = await recharge(owner, org, 1000);
    const payment = (await runWithContext(systemTenantContext('t', org, 't'), () =>
      billing.Payment.findOne({ organizationId: org }).lean(),
    ))!;
    return { org, order, payment };
  }
  async function signedEvent(
    event: string,
    entities: Record<string, Record<string, unknown>>,
    eventId: string,
  ) {
    const body = Buffer.from(
      razorpayEventBody(event, entities, Math.floor(clock.getTime() / 1000)),
    );
    return ingestPaymentWebhook(deps, body, signRazorpayBody(body, WEBHOOK_SECRET), eventId);
  }

  it('5e-B01: a second provider refund for the same request is debited and opens a case, never dropped', async () => {
    const { org, payment } = await paid('rv1');
    const r = await as('rv1', org, () =>
      requestRefund(deps, {
        paymentId: payment._id.toString(),
        amountPaise: '30000',
        reason: 'Closing',
      }),
    );
    await runWithContext(admin(), () =>
      decideRefund(deps, { refundId: r.refundId, approve: true, reason: 'approved' }),
    );
    await drain();
    expect((await wallet(org)).available).toBe(70_000n);
    await signedEvent(
      'refund.processed',
      {
        refund: {
          id: 'rfnd_dup000001',
          payment_id: payment.providerPaymentId,
          amount: 35400,
          status: 'processed',
          notes: { refund_ref: r.refundId },
        },
      },
      'evt_dup_refund_1',
    );
    await drain();
    expect((await wallet(org)).available).toBe(40_000n);
    expect(await billing.ReconciliationCase.countDocuments({ kind: 'external_refund' })).toBe(1);
    expect(await reconcileWallet(deps, org, 't')).toEqual([]);
  });

  it('5e-B02/S01: a payment the provider reports as refunded is never credited', async () => {
    const org = await newOrg('rv2');
    const { order } = await as('rv2', org, () =>
      createRechargeOrder(deps, { creditAmountPaise: '50000', clientRequestKey: key() }),
    );
    const o = (await runWithContext(systemTenantContext('t', org, 't'), () =>
      billing.PaymentOrder.findOne({
        _id: new Types.ObjectId(order.id),
        organizationId: org,
      }).lean(),
    ))!;
    const base: ProviderPayment = {
      providerPaymentId: 'pay_refunded01',
      providerOrderId: o.providerOrderId!,
      amountPaise: 59_000n,
      currency: 'INR',
      status: 'refunded',
      amountRefundedPaise: 59_000n,
    };
    expect(await creditFromPayment(deps, base, 'api', 't')).toBe('not_captured');
    expect(
      await creditFromPayment(
        deps,
        {
          ...base,
          providerPaymentId: 'pay_partref01',
          status: 'captured',
          amountRefundedPaise: 100n,
        },
        'api',
        't',
      ),
    ).toBe('not_captured');
    expect((await wallet(org)).available).toBe(0n);
    expect(
      await billing.ReconciliationCase.countDocuments({ kind: 'refunded_before_credit' }),
    ).toBe(2);
  });

  it('5e-B03/B12: an extra payment on a credited order is neither refunded nor charged back from the wallet', async () => {
    const { org, order } = await paid('rv3');
    const o = (await runWithContext(systemTenantContext('t', org, 't'), () =>
      billing.PaymentOrder.findOne({
        _id: new Types.ObjectId(order.id),
        organizationId: org,
      }).lean(),
    ))!;
    const extra: ProviderPayment = {
      providerPaymentId: 'pay_extra00001',
      providerOrderId: o.providerOrderId!,
      amountPaise: 118_000n,
      currency: 'INR',
      status: 'captured',
      amountRefundedPaise: 0n,
    };
    expect(await creditFromPayment(deps, extra, 'webhook', 't')).toBe('extra_payment');
    const p2 = (await runWithContext(systemTenantContext('t', org, 't'), () =>
      billing.Payment.findOne({ organizationId: org, providerPaymentId: 'pay_extra00001' }).lean(),
    ))!;
    expect(
      await code(
        as('rv3', org, () =>
          requestRefund(deps, {
            paymentId: p2._id.toString(),
            amountPaise: '1000',
            reason: 'Extra payment',
          }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
    await signedEvent(
      'payment.dispute.lost',
      { dispute: { id: 'disp_extra1', payment_id: 'pay_extra00001', amount: 118000 } },
      'evt_disp_extra',
    );
    await signedEvent(
      'refund.processed',
      {
        refund: {
          id: 'rfnd_extra001',
          payment_id: 'pay_extra00001',
          amount: 118000,
          status: 'processed',
        },
      },
      'evt_rfnd_extra',
    );
    await drain();
    expect((await wallet(org)).available).toBe(100_000n);
  });

  it('5e-B05: a dispute won after it was lost reverses the chargeback', async () => {
    const { org, payment } = await paid('rv4');
    for (const [ev, id] of [
      ['payment.dispute.created', 'e1'],
      ['payment.dispute.lost', 'e2'],
      ['payment.dispute.won', 'e3'],
    ] as const) {
      await signedEvent(
        ev,
        { dispute: { id: 'disp_rev01', payment_id: payment.providerPaymentId, amount: 118000 } },
        `evt_rev_${id}`,
      );
      await drain();
    }
    expect(await wallet(org)).toMatchObject({ available: 100_000n, dispute: 0n, outstanding: 0n });
    expect((await ledger(org)).map((e) => e.type)).toEqual([
      'RECHARGE_CREDIT',
      'DISPUTE_HOLD',
      'CHARGEBACK_DEBIT',
      'CHARGEBACK_REVERSAL',
    ]);
  });

  it('5e-B07/B08: a late charge can be reversed; deadlines are re-checked inside the transaction', async () => {
    await seedPricing();
    const org = await newOrg('rv5');
    await recharge('rv5', org, 500);
    const ctx = systemTenantContext('test-send', org, 't');
    const r = await runWithContext(ctx, () =>
      moneyTxn({ conn }, (s) =>
        reserveSingleInTxn(deps, s, ctx, {
          organizationId: org,
          ref: { kind: 't', id: 'l1' },
          category: 'utility',
          market: 'IN',
          idempotencyKey: 'l1',
        }),
      ),
    );
    expect((await expireReservationLines(deps)).released).toBe(0); // not due yet
    await runWithContext(ctx, () =>
      applyLineOutcome(deps, org, r.reservationId, { kind: 'release', reason: 'failed' }),
    );
    await runWithContext(ctx, () =>
      moneyTxn({ conn }, (s) => lateSettleInTxn(deps, s, ctx, org, r.reservationId, 'm-late')),
    );
    expect(
      await runWithContext(ctx, () =>
        moneyTxn({ conn }, (s) =>
          reverseSettlementInTxn(deps, s, ctx, org, r.reservationId, 'm-late'),
        ),
      ),
    ).toBe(true);
    const res = await runWithContext(ctx, () =>
      billing.Reservation.findOne({ _id: r.reservationId, organizationId: org }).lean(),
    );
    expect(res!.line!.status).toBe('reversed');
    expect((await wallet(org)).available).toBe(50_000n);
    expect(await reconcileWallet(deps, org, 't')).toEqual([]);
  });

  it('5e-B09: cancelling a past-due subscription ends it now and blocks sending', async () => {
    const org = await newOrg('rv6');
    const { order } = await as('rv6', org, () =>
      createSubscriptionOrder(deps, { clientRequestKey: key() }),
    );
    await as('rv6', org, () =>
      simulateMockCheckout(deps, { orderId: order.id, outcome: 'success' }),
    );
    await drain();
    clock = new Date('2027-01-03T10:00:01Z');
    await runSubscriptionRenewals(deps);
    expect(await as('rv6', org, () => cancelSubscription(deps))).toEqual({
      cancelled: true,
      effective: 'now',
    });
    expect(
      (await runWithContext(systemTenantContext('t', org, 't'), () =>
        billing.Wallet.findOne({ organizationId: org }).lean(),
      ))!.reservationsBlocked,
    ).toBe(true);
  });

  it('5e-S03/S04/B14: body replays under new event IDs, admin-triggered payments, ledger document writes', async () => {
    const body = Buffer.from('{"event":"invoice.paid","payload":{}}');
    const sig = signRazorpayBody(body, WEBHOOK_SECRET);
    expect((await ingestPaymentWebhook(deps, body, sig, 'evt_body_1')).status).toBe('accepted');
    expect((await ingestPaymentWebhook(deps, body, sig, 'evt_body_2')).status).toBe('duplicate');
    const org = await newOrg('rv7');
    await addMember(org, 'rv7', 'adm7', 'organization_admin');
    const { order } = await as('rv7', org, () =>
      createRechargeOrder(deps, { creditAmountPaise: '50000', clientRequestKey: key() }),
    );
    expect(
      await code(
        as('adm7', org, () =>
          simulateMockCheckout(deps, { orderId: order.id, outcome: 'success' }),
        ),
      ),
    ).toBe('FORBIDDEN');
    await as('rv7', org, () =>
      simulateMockCheckout(deps, { orderId: order.id, outcome: 'success' }),
    );
    await drain();
    const entry = await runWithContext(systemTenantContext('t', org, 't'), () =>
      billing.LedgerEntry.findOne({ organizationId: org }),
    );
    entry!.reason = 'tampered';
    await expect(
      runWithContext(systemTenantContext('t', org, 't'), () => entry!.save()),
    ).rejects.toThrow(/insert-only/);
    await expect(
      runWithContext(systemTenantContext('t', org, 't'), () => entry!.deleteOne()),
    ).rejects.toThrow(/insert-only/);
  });
});

describe('Phase 6d follow-up: refund discrepancies, stuck refunds, late payments (D-078)', () => {
  const sysOf = <T>(org: Types.ObjectId, fn: () => Promise<T>) =>
    runWithContext(systemTenantContext('t', org, 't'), fn);
  const asAdmin = <T>(fn: () => Promise<T>, userId = 'fin-1', reauth = true) =>
    runWithContext(admin(reauth, userId), fn);

  async function adminDeps(payments = deps.payments): Promise<AdminDeps> {
    const models = registerAdminModels(conn);
    await models.MoneyDecision.syncIndexes();
    for (const userId of ['fin-1', 'fin-2', 'fin-3']) {
      await models.PlatformAdmin.updateOne(
        { userId },
        {
          $set: {
            email: `${userId}@example.test`,
            status: 'active',
            grantedBy: 'test',
            grantedAt: clock,
          },
        },
        { upsert: true },
      );
    }
    return {
      conn,
      core,
      admin: models,
      billing: { ...deps, payments },
      outbox,
      now: () => clock,
      adjustmentExpiryMs: 7 * 24 * 3600_000,
    } as unknown as AdminDeps;
  }

  /** The real mock with some methods replaced (what the provider "answers"). */
  function provider(over: Partial<MockPaymentsProvider>): MockPaymentsProvider {
    return Object.assign(Object.create(mock) as MockPaymentsProvider, over);
  }
  const reports = (amountPaise: bigint, status: 'processed' | 'failed' = 'processed') =>
    provider({
      fetchRefund: async (pid: string, rid: string) => ({
        ...(await mock.fetchRefund(pid, rid)),
        amountPaise,
        status,
      }),
    });

  async function approvedRefund(owner: string) {
    clock = new Date(Date.now());
    const org = await newOrg(owner);
    await recharge(owner, org, 1000);
    const payment = (await sysOf(org, () =>
      billing.Payment.findOne({ organizationId: org }).lean(),
    ))!;
    const r = await as(owner, org, () =>
      requestRefund(deps, {
        paymentId: payment._id.toString(),
        amountPaise: '30000',
        reason: 'Follow-up test',
      }),
    );
    await runWithContext(admin(), () =>
      decideRefund(deps, { refundId: r.refundId, approve: true, reason: 'approved' }),
    );
    return { org, payment, refundId: r.refundId };
  }
  const refundOf = (org: Types.ObjectId, id: string) =>
    sysOf(org, () =>
      billing.Refund.findOne({ _id: new Types.ObjectId(id), organizationId: org }).lean(),
    );
  const caseOf = async (a: AdminDeps, kind: string, refundId: string) =>
    (await asAdmin(() => listCases(a, { kind }))).find((c) => c.refs.refundId === refundId)!;

  /** A submitted refund whose provider amount disagrees: flagged by the sweeper. */
  async function mismatched(owner: string, providerSays: bigint, status?: 'failed') {
    const x = await approvedRefund(owner);
    await submitRefund(deps, x.org, x.refundId, 't', 1);
    const lying = reports(providerSays, status);
    clock = new Date(Date.now() + 3 * 60_000);
    // A "failed" answer is not an amount mismatch, so flag with a processed one first.
    await sweepSubmittedRefunds({ ...deps, payments: reports(providerSays) });
    const a = await adminDeps(lying);
    const c = await caseOf(a, 'refund_amount_mismatch', x.refundId);
    return { ...x, a, c };
  }

  it('R51: needs a ticket, a reason and a second administrator; settles with new entries only, once', async () => {
    const x = await mismatched('r51a', 23_600n);
    expect(x.c).toMatchObject({ status: 'open', expected: '35400', actual: '23600' });
    // The true webhook arrives while under review: no money moves.
    await drain();
    expect(await wallet(x.org)).toMatchObject({ available: 70_000n, refundPending: 30_000n });
    // A note cannot close the case; no ticket, no reason, no re-authentication: refused.
    expect(
      await code(
        asAdmin(() => updateCase(x.a, { caseId: x.c.id, text: 'Close it', resolve: true })),
      ),
    ).toBe('CONFLICT');
    const input = {
      kind: 'refund_mismatch',
      caseId: x.c.id,
      ticketRef: 'SUP-101',
      reason: 'Razorpay dashboard shows a smaller refund',
    };
    for (const bad of [{ ticketRef: 'x' }, { reason: 'short' }, { amountPaise: '1' }]) {
      expect(await code(asAdmin(() => requestMoneyDecision(x.a, { ...input, ...bad })))).toBe(
        'VALIDATION_FAILED',
      );
    }
    expect(await code(asAdmin(() => requestMoneyDecision(x.a, input), 'fin-1', false))).toBe(
      'REAUTH_REQUIRED',
    );
    // A tenant user is not a platform administrator.
    expect(await code(as('r51a', x.org, () => requestMoneyDecision(x.a, input)))).not.toBe('ok');
    const { id } = await asAdmin(() => requestMoneyDecision(x.a, input));
    expect(await code(asAdmin(() => requestMoneyDecision(x.a, input), 'fin-2'))).toBe('CONFLICT');
    expect((await wallet(x.org)).refundPending).toBe(30_000n); // nothing moved yet

    const approve = { decisionId: id, approve: true, reason: 'Checked the dashboard' };
    const checked = { ...approve, evidenceChecked: true };
    expect(await code(asAdmin(() => decideMoneyDecision(x.a, checked)))).toBe('FORBIDDEN');
    expect(await code(asAdmin(() => decideMoneyDecision(x.a, approve), 'fin-2'))).toBe(
      'VALIDATION_FAILED',
    );
    // The provider record changed between request and approval.
    const changed = { ...x.a, billing: { ...deps, payments: reports(23_599n) } };
    expect(await code(asAdmin(() => decideMoneyDecision(changed, checked), 'fin-2'))).toBe(
      'CONFLICT',
    );
    const results = await Promise.allSettled(
      ['fin-2', 'fin-3', 'fin-2'].map((u) => asAdmin(() => decideMoneyDecision(x.a, checked), u)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);

    expect(await wallet(x.org)).toMatchObject({ available: 80_000n, refundPending: 0n });
    const entries = await ledger(x.org);
    expect(entries.map((e) => e.type)).toEqual([
      'RECHARGE_CREDIT',
      'REFUND_HOLD',
      'REFUND_DEBIT',
      'REFUND_HOLD_RELEASE',
    ]);
    const refund = (await refundOf(x.org, x.refundId))!;
    expect(refund.status).toBe('processed');
    expect(String(refund.providerAmountPaise)).toBe('35400'); // the original stays
    expect(String(refund.settled!.providerAmountPaise)).toBe('23600');
    expect(await reconcileWallet(deps, x.org, 't')).toEqual([]);
    expect((await caseOf(x.a, 'refund_amount_mismatch', x.refundId)) ?? null).toBeNull();
    const decision = await x.a.admin.MoneyDecision.findById(id).lean();
    expect(decision).toMatchObject({ status: 'applied', requestedBy: 'fin-1' });
    expect(decision!.decidedBy).not.toBe('fin-1');
    expect(
      await core.PlatformAuditLog.countDocuments({
        organizationId: x.org,
        action: 'billing.money_decision_applied',
      }),
    ).toBe(1);
    expect(
      await outbox.countDocuments({
        type: 'notify.dispatch',
        'payload.kind': 'discrepancy_resolved',
        organizationId: x.org,
      } as never),
    ).toBe(1);
    // A replayed approval and a repeated sweep change nothing.
    expect(await code(asAdmin(() => decideMoneyDecision(x.a, checked), 'fin-3'))).toBe('NOT_FOUND');
    clock = new Date(clock.getTime() + 3600_000);
    await sweepSubmittedRefunds(deps);
    await drain();
    expect(await ledger(x.org)).toHaveLength(4);
  });

  it.each([
    ['more than recorded', 47_200n, undefined, 60_000n, 'REFUND_DEBIT_EXTERNAL'],
    ['a failure', 23_600n, 'failed' as const, 100_000n, 'REFUND_HOLD_RELEASE'],
  ])('R51: the provider reports %s', async (_n, says, status, available, lastType) => {
    const x = await mismatched(`r51-${says}-${status ?? 'ok'}`, says, status);
    const { id } = await asAdmin(() =>
      requestMoneyDecision(x.a, {
        kind: 'refund_mismatch',
        caseId: x.c.id,
        ticketRef: 'SUP-102',
        reason: 'Provider record differs from ours',
      }),
    );
    await asAdmin(
      () =>
        decideMoneyDecision(x.a, {
          decisionId: id,
          approve: true,
          reason: 'Confirmed',
          evidenceChecked: true,
        }),
      'fin-2',
    );
    expect(await wallet(x.org)).toMatchObject({ available, refundPending: 0n });
    expect((await ledger(x.org)).at(-1)!.type).toBe(lastType);
    expect(await reconcileWallet(deps, x.org, 't')).toEqual([]);
  });

  it('R52: a lost response is adopted by receipt, never created twice', async () => {
    for (const [owner, path] of [
      ['r52a', 'monitor'],
      ['r52b', 'retry'],
    ] as const) {
      const x = await approvedRefund(owner);
      let creates = 0;
      const losing = provider({
        createRefund: async (i: Parameters<MockPaymentsProvider['createRefund']>[0]) => {
          creates++;
          await mock.createRefund(i);
          throw new PaymentsProviderError('timeout', true);
        },
      });
      const d = { ...deps, payments: losing };
      await expect(submitRefund(d, x.org, x.refundId, 't', 1)).rejects.toThrow('timeout');
      await outbox.deleteMany({
        type: trusted({ $in: ['mock.payment_webhook', 'payments.refund_submit'] }) as never,
      });
      if (path === 'retry') {
        await submitRefund(d, x.org, x.refundId, 't', 2);
      } else {
        clock = new Date(Date.now() + 6 * 60_000);
        expect((await monitorRefunds(d)).adopted).toBe(1);
      }
      expect(creates).toBe(1);
      expect((await refundOf(x.org, x.refundId))!.status).toBe('submitted');
      clock = new Date(Date.now() + 20 * 60_000);
      await sweepSubmittedRefunds(deps);
      expect(await wallet(x.org)).toMatchObject({ available: 70_000n, refundPending: 0n });
      expect((await ledger(x.org)).filter((e) => e.type === 'REFUND_DEBIT')).toHaveLength(1);
    }
  });

  it('R52: escalates by age, then releases a never-sent refund with two administrators', async () => {
    const x = await approvedRefund('r52c');
    const a = await adminDeps();
    const told: string[] = [];
    const run = () =>
      monitorRefunds(deps, (_s, e) => {
        told.push(e.priority);
        return Promise.resolve();
      });
    const at = (hours: number) => {
      clock = new Date(Date.now() + hours * 3600_000);
    };
    at(1);
    expect((await run()).escalated).toBe(0);
    for (const [hours, priority] of [
      [25, 'warning'],
      [73, 'billing'],
      [169, 'high'],
    ] as const) {
      at(hours);
      expect((await run()).escalated).toBe(1);
      expect((await run()).escalated).toBe(0);
      expect((await caseOf(a, 'refund_stuck', x.refundId)).priority).toBe(priority);
    }
    expect(told).toEqual(['billing', 'high']);
    expect(await wallet(x.org)).toMatchObject({ refundPending: 30_000n }); // escalation moves nothing

    const c = await caseOf(a, 'refund_stuck', x.refundId);
    const input = {
      kind: 'refund_release_unsent',
      caseId: c.id,
      ticketRef: 'SUP-103',
      reason: 'The refund never reached Razorpay',
    };
    // While a job could still send it, nothing may be released.
    expect(await code(asAdmin(() => requestMoneyDecision(a, input)))).toBe('CONFLICT');
    await outbox.deleteMany({ type: 'payments.refund_submit' });
    // An incomplete provider list cannot prove absence.
    const partial = provider({
      listRefunds: () => Promise.resolve({ refunds: [], unreadable: 1 }),
    });
    expect(
      await code(
        asAdmin(() =>
          requestMoneyDecision({ ...a, billing: { ...deps, payments: partial } }, input),
        ),
      ),
    ).toBe('CONFLICT');
    const { id } = await asAdmin(() => requestMoneyDecision(a, input));
    await asAdmin(
      () =>
        decideMoneyDecision(a, {
          decisionId: id,
          approve: true,
          reason: 'Checked the dashboard',
          evidenceChecked: true,
        }),
      'fin-2',
    );
    expect(await wallet(x.org)).toMatchObject({ available: 100_000n, refundPending: 0n });
    expect((await refundOf(x.org, x.refundId))!.status).toBe('failed');
    expect(await reconcileWallet(deps, x.org, 't')).toEqual([]);
    // The reconciliation history is complete and cannot be edited.
    const history = await sysOf(x.org, () =>
      billing.ReconciliationEvent.find({ organizationId: x.org }).sort({ at: 1 }).lean(),
    );
    expect(history.map((h) => h.outcome)).toEqual(
      expect.arrayContaining(['escalated_warning', 'escalated_billing', 'escalated_high']),
    );
    await expect(
      sysOf(x.org, () =>
        billing.ReconciliationEvent.updateOne(
          { organizationId: x.org },
          { $set: { outcome: 'edited' } },
        ),
      ),
    ).rejects.toThrow();
  });

  it('review: escalation reached while only requested restarts after approval', async () => {
    clock = new Date(Date.now());
    const owner = 'r52-req';
    const org = await newOrg(owner);
    await recharge(owner, org, 1000);
    const payment = (await sysOf(org, () =>
      billing.Payment.findOne({ organizationId: org }).lean(),
    ))!;
    const r = await as(owner, org, () =>
      requestRefund(deps, {
        paymentId: payment._id.toString(),
        amountPaise: '30000',
        reason: 'Waiting for a decision',
      }),
    );
    const base = Date.now();
    clock = new Date(base + 8 * 86_400_000);
    expect((await monitorRefunds(deps)).escalated).toBe(1);
    expect((await refundOf(org, r.refundId))!.escalationLevel).toBe(3);
    await runWithContext(admin(), () =>
      decideRefund(deps, { refundId: r.refundId, approve: true, reason: 'approved late' }),
    );
    const after = (await refundOf(org, r.refundId))!;
    expect(after.escalationLevel).toBeUndefined();
    expect((await monitorRefunds(deps)).escalated).toBe(0); // the clock restarted at approval
    clock = new Date(clock.getTime() + 25 * 3600_000);
    expect((await monitorRefunds(deps)).escalated).toBe(1); // money is held now: watched again
  });

  it('review: a dead submit job cannot be replayed once the hold is released, and a replay blocks the release', async () => {
    const jobOf = (id: string) => ({ dedupKey: `refund-submit:${id}` });
    const a = await adminDeps();
    const age = async (owner: string) => {
      const x = await approvedRefund(owner);
      await outbox.updateMany(jobOf(x.refundId), { $set: { status: 'dead' } });
      clock = new Date(Date.now() + 25 * 3600_000);
      await monitorRefunds(deps);
      const c = await caseOf(a, 'refund_stuck', x.refundId);
      const input = {
        kind: 'refund_release_unsent',
        caseId: c.id,
        ticketRef: 'SUP-201',
        reason: 'The refund never reached Razorpay',
      };
      const { id } = await asAdmin(() => requestMoneyDecision(a, input));
      return { ...x, id };
    };
    const approve = (id: string) => ({
      decisionId: id,
      approve: true,
      reason: 'Checked the dashboard',
      evidenceChecked: true,
    });
    // Released: the dead job is closed, so a later replay finds nothing to replay.
    const one = await age('r52-m1a');
    await asAdmin(() => decideMoneyDecision(a, approve(one.id)), 'fin-2');
    const closed = (await outbox.findOne(jobOf(one.refundId)).lean())!;
    expect(closed.status).toBe('done');
    expect(
      await code(
        asAdmin(() =>
          replayDeadJob(a, { eventId: closed._id.toString(), reason: 'replay after release' }),
        ),
      ),
    ).toBe('NOT_FOUND');
    expect((await refundOf(one.org, one.refundId))!.status).toBe('failed');
    // Replayed between the request and the approval: the release is refused, money stays held.
    const two = await age('r52-m1b');
    await outbox.updateMany(jobOf(two.refundId), { $set: { status: 'pending' } });
    expect(await code(asAdmin(() => decideMoneyDecision(a, approve(two.id)), 'fin-2'))).toBe(
      'CONFLICT',
    );
    expect(await wallet(two.org)).toMatchObject({ refundPending: 30_000n });
    expect((await refundOf(two.org, two.refundId))!.status).toBe('approved');
  });

  it('review: a refund the provider created during a release is reported, not lost', async () => {
    const x = await approvedRefund('r52-late');
    // The refund is released (as "never sent") while the provider call is in flight.
    const slow = provider({
      createRefund: async (input: Parameters<MockPaymentsProvider['createRefund']>[0]) => {
        const pr = await mock.createRefund(input);
        await sysOf(x.org, () =>
          billing.Refund.updateOne(
            { _id: new Types.ObjectId(x.refundId), organizationId: x.org },
            { $set: { status: 'failed' } },
          ),
        );
        return pr;
      },
    });
    await submitRefund({ ...deps, payments: slow }, x.org, x.refundId, 't', 1);
    const a = await adminDeps();
    const found = (await asAdmin(() => listCases(a, { kind: 'refund_paid_after_release' }))).find(
      (c) => c.refs.refundId === x.refundId,
    );
    expect(found).toBeTruthy();
  });

  it('review: an approval applies only the amounts both administrators saw', async () => {
    const x = await mismatched('r51-drift', 23_600n);
    const { id } = await asAdmin(() =>
      requestMoneyDecision(x.a, {
        kind: 'refund_mismatch',
        caseId: x.c.id,
        ticketRef: 'SUP-301',
        reason: 'Razorpay dashboard shows a smaller refund',
      }),
    );
    // An outside refund on the same payment is processed before the approval.
    await sysOf(x.org, () =>
      billing.Payment.updateOne(
        { _id: x.payment._id, organizationId: x.org },
        { $set: { walletRefundedPaise: 99_000n } },
      ),
    );
    expect(
      await code(
        asAdmin(
          () =>
            decideMoneyDecision(x.a, {
              decisionId: id,
              approve: true,
              reason: 'Checked the dashboard',
              evidenceChecked: true,
            }),
          'fin-2',
        ),
      ),
    ).toBe('CONFLICT');
    expect(await wallet(x.org)).toMatchObject({ available: 70_000n, refundPending: 30_000n });
  });

  /** SIMULATION: ages the order with the injected clock against the mock provider. */
  it.each([
    [10, 'success_silent' as const],
    [45, 'success' as const],
  ])('R53: a payment on a %i-day-old order is credited once (%s)', async (days, outcome) => {
    clock = new Date(Date.now());
    const owner = `r53-${days}`;
    const org = await newOrg(owner);
    const { order } = await as(owner, org, () =>
      createRechargeOrder(deps, { creditAmountPaise: '100000', clientRequestKey: key() }),
    );
    const stored = (await sysOf(org, () =>
      billing.PaymentOrder.findOne({
        _id: new Types.ObjectId(order.id),
        organizationId: org,
      }).lean(),
    ))!;
    clock = new Date(Date.now() + days * 86_400_000);
    expect((await sweepPaymentOrders(deps)).checked).toBe(1); // still checked, now expired
    clock = new Date(clock.getTime() + 8 * 86_400_000);
    const paid = await mock.simulateCheckout(stored.providerOrderId!, outcome);
    if (outcome === 'success') await drain();
    await sweepPaymentOrders(deps);
    await sweepPaymentOrders(deps);
    expect(await creditFromPayment(deps, paid, 'webhook', 't')).toBe('already');
    expect((await wallet(org)).available).toBe(100_000n);
    expect(await ledger(org)).toHaveLength(1);
  });

  it('R53: polling slows with age and never stops; a bad record or a failing order is isolated', async () => {
    const d = 86_400_000;
    expect([0, 2 * d, 10 * d, 60 * d, 400 * d].map(orderSweepDelay)).toEqual([
      5 * 60_000,
      3600_000,
      d,
      7 * d,
      30 * d,
    ]);
    clock = new Date(Date.now());
    const ids: string[] = [];
    const orgs: Types.ObjectId[] = [];
    for (const owner of ['r53x', 'r53y']) {
      const org = await newOrg(owner);
      const { order } = await as(owner, org, () =>
        createRechargeOrder(deps, { creditAmountPaise: '100000', clientRequestKey: key() }),
      );
      const o = (await sysOf(org, () =>
        billing.PaymentOrder.findOne({
          _id: new Types.ObjectId(order.id),
          organizationId: org,
        }).lean(),
      ))!;
      await mock.simulateCheckout(o.providerOrderId!, 'success_silent');
      ids.push(o.providerOrderId!);
      orgs.push(org);
    }
    const broken = provider({
      fetchOrderPayments: async (id: string, onUnreadable?: (ref: string) => void) => {
        if (id === ids[0]) throw new PaymentsProviderError('server error', true);
        onUnreadable?.('pay_garbled');
        return mock.fetchOrderPayments(id);
      },
    });
    for (let i = 0; i < 5; i++) {
      clock = new Date(clock.getTime() + 2 * 3600_000);
      await sweepPaymentOrders({ ...deps, payments: broken });
    }
    expect((await wallet(orgs[1]!)).available).toBe(100_000n);
    for (const kind of ['order_check_failing', 'payment_record_unreadable']) {
      expect(await billing.ReconciliationCase.countDocuments({ kind })).toBe(1);
    }
    clock = new Date(clock.getTime() + 2 * 3600_000);
    await sweepPaymentOrders(deps); // the provider recovers
    expect((await wallet(orgs[0]!)).available).toBe(100_000n);
  });
});

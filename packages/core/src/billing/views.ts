import { trusted } from '@spectra/database';
import { ENTRY_TYPES, type EntryType } from '@spectra/billing-math';
import { AppError } from '@spectra/shared-types';
import { Types } from 'mongoose';
import { z } from 'zod';
import { recordAudit } from '../audit';
import { decide, type Action } from '../authz/matrix';
import { assertCan } from '../authz/policy';
import { currentContext, type RequestContext } from '../context';
import type { LedgerEntryDoc } from './models';
import { priceTable, resolvePricingVersion } from './pricing';
import { refundable, refundSplit } from './refunds';
import { ensureSubscription, subscriptionView } from './subscriptions';
import { balancesOf, big, ensureWallet, type BillingDeps, moneyTxn } from './wallet';

/** Read models and small settings for the billing screens (UX 5.9, BILL-017/018/026). */

function allowed(ctx: RequestContext | undefined, action: Action): boolean {
  const role = ctx?.tenant?.role;
  return !!role && decide(role, action).kind === 'allow';
}

/** Plain names for ledger entry types (UX 5.9). */
export const ENTRY_LABELS: Record<EntryType, string> = {
  RECHARGE_CREDIT: 'Recharge',
  ADJUSTMENT_CREDIT: 'Adjustment (credit)',
  CHARGEBACK_REVERSAL: 'Chargeback reversed',
  RESERVE: 'Reserved for sending',
  RELEASE: 'Released',
  SETTLE: 'Charged for messages',
  SETTLEMENT_REVERSAL: 'Charge reversed',
  REFUND_HOLD: 'Held for refund',
  REFUND_HOLD_RELEASE: 'Refund hold released',
  REFUND_DEBIT: 'Refund',
  REFUND_DEBIT_EXTERNAL: 'Refund (outside the platform)',
  DISPUTE_HOLD: 'Held for payment dispute',
  DISPUTE_HOLD_RELEASE: 'Dispute hold released',
  CHARGEBACK_DEBIT: 'Chargeback',
  ADJUSTMENT_DEBIT: 'Adjustment (debit)',
  OUTSTANDING_CHARGE: 'Amount owed',
  OUTSTANDING_SETTLED: 'Owed amount cleared',
};

const s = (v: unknown) => big(v).toString();

function entryView(e: LedgerEntryDoc) {
  return {
    seq: e.seq,
    at: e.createdAt.toISOString(),
    type: e.type,
    label: ENTRY_LABELS[e.type as EntryType] ?? e.type,
    amountPaise: s(e.amountPaise),
    availableDeltaPaise: s(e.deltas.available),
    availableAfterPaise: s(e.balancesAfter.available),
    reference: e.ref.label ?? e.ref.kind,
    referenceId: e.ref.id,
  };
}
export type LedgerEntryView = ReturnType<typeof entryView>;

export async function getWalletSummary(deps: BillingDeps) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'wallet.view_balance');
  await ensureWallet(deps, tenant.organizationId);
  const w = (await deps.billing.Wallet.findOne({ organizationId: tenant.organizationId }).lean())!;
  const b = balancesOf(w);
  const sub = await ensureSubscription(deps, tenant.organizationId);
  const recent = allowed(ctx, 'wallet.view_ledger')
    ? (
        await deps.billing.LedgerEntry.find({ organizationId: tenant.organizationId })
          .sort({ seq: -1 })
          .limit(5)
          .lean()
      ).map(entryView)
    : [];
  const version = await resolvePricingVersion(deps, {
    organizationId: tenant.organizationId,
    planCode: sub.planCode,
    at: deps.now(),
  });
  return {
    availablePaise: b.available.toString(),
    reservedPaise: b.reserved.toString(),
    holdsPaise: (b.refundPending + b.dispute).toString(),
    outstandingPaise: b.outstanding.toString(),
    lowBalanceThresholdPaise: s(w.lowBalanceThresholdPaise),
    lowBalance: w.lowBalanceState === 'alerted',
    reservationsBlocked: w.reservationsBlocked,
    subscription: subscriptionView(sub, deps.now()),
    recent,
    prices: version
      ? {
          synthetic: version.synthetic,
          effectiveFrom: version.effectiveFrom.toISOString(),
          rows: priceTable(version)
            .filter((r) => r.market === 'IN' || r.market === 'OTHER')
            .map((r) => ({
              category: r.category,
              market: r.market,
              pricePaise: r.pricePaise.toString(),
            })),
        }
      : null,
    can: {
      recharge: allowed(ctx, 'wallet.recharge'),
      viewLedger: allowed(ctx, 'wallet.view_ledger'),
      setThreshold: allowed(ctx, 'wallet.low_balance_threshold'),
      requestRefund: allowed(ctx, 'wallet.request_refund'),
      viewSubscription: allowed(ctx, 'subscription.view'),
      paySubscription: allowed(ctx, 'subscription.pay'),
      cancelSubscription: allowed(ctx, 'subscription.cancel'),
    },
    limits: {
      rechargeMinPaise: deps.config.rechargeMinPaise.toString(),
      rechargeMaxPaise: deps.config.rechargeMaxPaise.toString(),
      gstRateBps: deps.config.gstRateBps,
    },
    paymentsTestMode: deps.payments.testMode,
    paymentsProvider: deps.payments.name,
  };
}

/** BILL-017: low-balance threshold (owner / billing manager). */
export async function setLowBalanceThreshold(deps: BillingDeps, input: unknown) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'wallet.low_balance_threshold');
  const parsed = z
    .strictObject({ thresholdPaise: z.string().regex(/^\d{1,10}$/) })
    .safeParse(input);
  if (!parsed.success)
    throw new AppError('VALIDATION_FAILED', 'Invalid amount', { fields: ['thresholdPaise'] });
  const value = BigInt(parsed.data.thresholdPaise);
  await ensureWallet(deps, tenant.organizationId);
  const w = (await deps.billing.Wallet.findOne({ organizationId: tenant.organizationId }).lean())!;
  const state = big(w.available) < value ? w.lowBalanceState : 'normal';
  await moneyTxn(deps, async (session) => {
    const res = await deps.billing.Wallet.updateOne(
      { _id: w._id, organizationId: tenant.organizationId, version: w.version },
      { $set: { lowBalanceThresholdPaise: value, lowBalanceState: state, version: w.version + 1 } },
      { session },
    );
    if (res.modifiedCount !== 1) throw new AppError('CONFLICT', 'The wallet changed; try again');
    await recordAudit(
      deps.core,
      ctx!,
      {
        action: 'billing.low_balance_threshold_changed',
        target: { kind: 'wallet', id: w._id.toString() },
        diff: { from: s(w.lowBalanceThresholdPaise), to: value.toString() },
      },
      session,
      deps.now(),
    );
  });
  return { thresholdPaise: value.toString() };
}

const ledgerFilter = z.strictObject({
  type: z.enum(ENTRY_TYPES).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  beforeSeq: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

function ledgerQuery(organizationId: Types.ObjectId, f: z.infer<typeof ledgerFilter>) {
  const createdAt: Record<string, Date> = {};
  if (f.from) createdAt.$gte = new Date(`${f.from}T00:00:00+05:30`);
  if (f.to) createdAt.$lt = new Date(new Date(`${f.to}T00:00:00+05:30`).getTime() + 86_400_000);
  return {
    organizationId,
    ...(f.type ? { type: f.type } : {}),
    ...(Object.keys(createdAt).length ? { createdAt: trusted(createdAt) as unknown as Date } : {}),
    ...(f.beforeSeq ? { seq: trusted({ $lt: f.beforeSeq }) as unknown as number } : {}),
  };
}

/** BILL-018: ledger with filters (tenant-scoped, newest first, keyset pagination). */
export async function listLedger(deps: BillingDeps, input: unknown) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'wallet.view_ledger');
  const parsed = ledgerFilter.safeParse(input ?? {});
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', 'Invalid filter');
  const rows = await deps.billing.LedgerEntry.find(ledgerQuery(tenant.organizationId, parsed.data))
    .sort({ seq: -1 })
    .limit(parsed.data.limit + 1)
    .lean();
  const more = rows.length > parsed.data.limit;
  const page = rows.slice(0, parsed.data.limit).map(entryView);
  return { entries: page, nextBeforeSeq: more ? page[page.length - 1]!.seq : null };
}

/** Neutralizes spreadsheet formulas (same rule as contact export, CRM-012). */
const cell = (v: string) => {
  const t = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
const rupees = (paise: bigint) => {
  const neg = paise < 0n;
  const a = neg ? -paise : paise;
  return `${neg ? '-' : ''}${(a / 100n).toString()}.${(a % 100n).toString().padStart(2, '0')}`;
};

/** BILL-018: CSV export of the filtered ledger (≤ 50,000 rows, audited). */
export async function exportLedgerCsv(deps: BillingDeps, input: unknown): Promise<string> {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'wallet.view_ledger');
  const parsed = ledgerFilter.omit({ beforeSeq: true, limit: true }).safeParse(input ?? {});
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', 'Invalid filter');
  const rows = await deps.billing.LedgerEntry.find(
    ledgerQuery(tenant.organizationId, { ...parsed.data, limit: 50_000 }),
  )
    .sort({ seq: 1 })
    .limit(50_000)
    .lean();
  const lines = [
    'seq,date_utc,type,description,amount_inr,available_change_inr,available_after_inr,reference',
    ...rows.map((e) =>
      [
        String(e.seq),
        e.createdAt.toISOString(),
        e.type,
        cell(ENTRY_LABELS[e.type as EntryType] ?? e.type),
        rupees(big(e.amountPaise)),
        rupees(big(e.deltas.available)),
        rupees(big(e.balancesAfter.available)),
        cell(`${e.ref.kind}:${e.ref.id}`),
      ].join(','),
    ),
  ];
  await moneyTxn(deps, (session) =>
    recordAudit(
      deps.core,
      ctx!,
      {
        action: 'billing.ledger_exported',
        target: { kind: 'wallet', id: tenant.organizationId.toString() },
        diff: { rows: rows.length },
      },
      session,
      deps.now(),
    ),
  );
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/** BILL-026: orders and payments with statuses; refundable amounts for billing roles. */
export async function listPayments(deps: BillingDeps) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'wallet.view_ledger');
  const orders = await deps.billing.PaymentOrder.find({ organizationId: tenant.organizationId })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  const payments = await deps.billing.Payment.find({
    organizationId: tenant.organizationId,
    orderId: trusted({ $in: orders.map((o) => o._id) }) as unknown as Types.ObjectId,
  }).lean();
  const refunds = await deps.billing.Refund.find({ organizationId: tenant.organizationId })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  const wallet = await deps.billing.Wallet.findOne({
    organizationId: tenant.organizationId,
  }).lean();
  const wb = wallet ? balancesOf(wallet) : { available: 0n, outstanding: 0n };
  const canRefund = allowed(ctx, 'wallet.request_refund');
  return {
    orders: orders.map((o) => {
      const ps = payments.filter((p) => p.orderId.equals(o._id));
      return {
        id: o._id.toString(),
        purpose: o.purpose,
        status: o.status,
        createdAt: o.createdAt.toISOString(),
        creditPaise: s(o.creditAmountPaise),
        taxPaise: s(o.taxAmountPaise),
        totalPaise: s(o.totalPaise),
        payments: ps.map((p) => {
          const max = canRefund ? refundable(wb, o, p) : 0n;
          const openRefund = refunds.some(
            (r) =>
              r.paymentId.equals(p._id) &&
              ['requested', 'approved', 'submitted'].includes(r.status),
          );
          return {
            id: p._id.toString(),
            providerPaymentId: p.providerPaymentId,
            status: p.status,
            method: p.method ?? null,
            amountPaise: s(p.amountPaise),
            refundedPaise: s(p.refundedPaise),
            credited: p.credited,
            refundableWalletPaise: openRefund ? '0' : max.toString(),
            openRefund,
          };
        }),
      };
    }),
    refunds: refunds.map((r) => ({
      id: r._id.toString(),
      paymentId: r.paymentId.toString(),
      status: r.status,
      walletPaise: s(r.walletAmountPaise),
      taxPaise: s(r.taxAmountPaise),
      totalPaise: s(r.providerAmountPaise),
      createdAt: r.createdAt.toISOString(),
    })),
    outstandingPaise: wb.outstanding.toString(),
  };
}

/** Refund preview for the request form (UX 5.9): wallet part, tax part, total to the payment method. */
export async function previewRefund(deps: BillingDeps, paymentId: string, amountPaise: string) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'wallet.request_refund');
  if (!Types.ObjectId.isValid(paymentId) || !/^\d{1,12}$/.test(amountPaise)) {
    throw new AppError('VALIDATION_FAILED', 'Invalid input');
  }
  const p = await deps.billing.Payment.findOne({
    _id: new Types.ObjectId(paymentId),
    organizationId: tenant.organizationId,
  }).lean();
  if (!p) throw new AppError('NOT_FOUND', 'Payment not found');
  const o = await deps.billing.PaymentOrder.findOne({
    _id: p.orderId,
    organizationId: tenant.organizationId,
  }).lean();
  const w = await deps.billing.Wallet.findOne({ organizationId: tenant.organizationId }).lean();
  if (!o || !w) throw new AppError('NOT_FOUND', 'Payment not found');
  const max = refundable(balancesOf(w), o, p);
  const amount = BigInt(amountPaise);
  const split = refundSplit(o, amount > max ? max : amount);
  return {
    maxPaise: max.toString(),
    walletPaise: split.walletAmount.toString(),
    taxPaise: split.taxAmount.toString(),
    totalPaise: split.providerAmount.toString(),
  };
}

/** BILL-026: non-tax payment receipt (R1). Tax invoices need INV-001 and legal review. */
export async function getReceipt(deps: BillingDeps, paymentId: string) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'wallet.view_ledger');
  if (!Types.ObjectId.isValid(paymentId)) throw new AppError('NOT_FOUND', 'Payment not found');
  const p = await deps.billing.Payment.findOne({
    _id: new Types.ObjectId(paymentId),
    organizationId: tenant.organizationId,
  }).lean();
  if (!p || !p.credited) throw new AppError('NOT_FOUND', 'Payment not found');
  const o = (await deps.billing.PaymentOrder.findOne({
    _id: p.orderId,
    organizationId: tenant.organizationId,
  }).lean())!;
  const org = await deps.core.Organization.findById(tenant.organizationId).lean();
  return {
    receiptNumber: `R-${p._id.toString().slice(-10).toUpperCase()}`,
    organizationName: org?.name ?? '',
    purpose: o.purpose,
    paidAt: (p.capturedAt ?? p.createdAt).toISOString(),
    providerPaymentId: p.providerPaymentId,
    method: p.method ?? null,
    creditPaise: s(o.creditAmountPaise),
    taxPaise: s(o.taxAmountPaise),
    taxRateBps: o.taxRateBps,
    totalPaise: s(o.totalPaise),
    testMode: deps.payments.testMode,
  };
}

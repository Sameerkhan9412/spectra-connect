import { Schema, type Connection, type Model, type Types } from 'mongoose';
import { blockNonInserts } from '../models';
import { tenantGuardPlugin } from '../tenant-guard';

/**
 * Billing models (DATA_MODEL §3.6, BILLING_DESIGN). Money is stored as Int64 (`Schema.Types.BigInt`)
 * in paise or micro-paise. Lean reads return BSON Long objects, so every read goes through `big()`
 * (money.ts); money fields are never changed with `$inc` (Mongoose stores some nested BigInt
 * increments as doubles), only `$set` with values computed in bigint under a version check.
 */

/** A stored Int64 money value; read with `big()`. */
export type StoredMoney = bigint;

const Money = { type: Schema.Types.BigInt, required: true, default: 0n } as const;
const opts = { timestamps: true, versionKey: false as const, strict: 'throw' as const };
const INSERT_ONLY = [
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndDelete',
  'findOneAndReplace',
] as const;

export interface BucketMoney {
  available: StoredMoney;
  reserved: StoredMoney;
  refundPending: StoredMoney;
  dispute: StoredMoney;
  outstanding: StoredMoney;
}
const bucketFields = () => ({
  available: Money,
  reserved: Money,
  refundPending: Money,
  dispute: Money,
  outstanding: Money,
});

// ---------------------------------------------------------------- plans & subscriptions

export const PLAN_STATUSES = ['active', 'retired'] as const;
export interface PlanDoc {
  _id: Types.ObjectId;
  code: string;
  version: number;
  name: string;
  pricePaise: StoredMoney;
  period: 'month';
  quotas: { users: number; contacts: number; numbers: number };
  status: (typeof PLAN_STATUSES)[number];
  /** Created from configuration for development (price PROVISIONAL until the owner confirms). */
  provisional: boolean;
  createdAt: Date;
}

export const SUBSCRIPTION_STATUSES = [
  'pending_payment',
  'active',
  'past_due',
  'suspended',
  'cancelled',
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];
export interface SubscriptionDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  planId: Types.ObjectId;
  planCode: string;
  pricePaise: StoredMoney;
  status: SubscriptionStatus;
  currentPeriodStart?: Date;
  currentPeriodEnd?: Date;
  graceEndsAt?: Date;
  cancelAtPeriodEnd: boolean;
  remindersSent: string[];
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

// ---------------------------------------------------------------- wallet & ledger

export interface WalletDoc extends BucketMoney {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  currency: 'INR';
  ledgerSeq: number;
  lowBalanceThresholdPaise: StoredMoney;
  lowBalanceState: 'normal' | 'alerted';
  /** BILL-028: set on subscription cancellation or org deletion; every reserve checks it. */
  reservationsBlocked: boolean;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface LedgerEntryDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  walletId: Types.ObjectId;
  seq: number;
  type: string;
  amountPaise: StoredMoney;
  deltas: BucketMoney;
  balancesAfter: BucketMoney;
  idempotencyKey: string;
  ref: { kind: string; id: string; label?: string };
  actor: { type: string; id: string };
  reason?: string;
  createdAt: Date;
}

/** SM-003; `reversed` = provider-confirmed non-billable after a charge (compensating entry). */
export const LINE_STATUSES = [
  'held',
  'pending_reconciliation',
  'settled',
  'released',
  'reversed',
] as const;
export type LineStatus = (typeof LINE_STATUSES)[number];
export interface ReservationLine {
  status: LineStatus;
  amountPaise: StoredMoney;
  generation: number;
  category: string;
  market: string;
  pricingVersionId: Types.ObjectId;
  unitPriceMicroPaise: StoredMoney;
  deadlineAt: Date;
  settledPaise?: StoredMoney;
  messageId?: string;
  /** CR-009 (D-070): reconciliation window ended with no status; funds stay held for an admin decision. */
  escalatedAt?: Date;
  /** D-078: when the outcome became uncertain, and when the customer was told about the hold. */
  uncertainSince?: Date;
  heldNoticeAt?: Date;
}
export interface ReservationDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  walletId: Types.ObjectId;
  kind: 'single' | 'campaign';
  ref: { kind: string; id: string };
  totalPaise: StoredMoney;
  heldPaise: StoredMoney;
  settledLinePaise: StoredMoney;
  releasedPaise: StoredMoney;
  returnedPaise: StoredMoney;
  pendingReconciliationPaise: StoredMoney;
  lineCount: number;
  openLineCount: number;
  status: 'active' | 'closed';
  idempotencyKey: string;
  line?: ReservationLine;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

// ---------------------------------------------------------------- payments

export const ORDER_STATUSES = [
  'created',
  'attempted',
  'paid',
  'credited',
  'expired',
  'failed',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export interface PaymentOrderDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  purpose: 'recharge' | 'subscription';
  clientRequestKey: string;
  provider: string;
  providerOrderId?: string;
  creditAmountPaise: StoredMoney;
  taxAmountPaise: StoredMoney;
  taxRateBps: number;
  totalPaise: StoredMoney;
  currency: 'INR';
  status: OrderStatus;
  subscriptionId?: Types.ObjectId;
  createdBy: string;
  expiresAt: Date;
  sweepAt: Date;
  lastCheckedAt?: Date;
  creditedPaymentId?: Types.ObjectId;
  creditedAt?: Date;
  /** R53: consecutive failed provider checks, and the last recorded check outcome. */
  checkFailures?: number;
  lastOutcome?: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export const PAYMENT_STATUSES = [
  'authorized',
  'captured',
  'failed',
  'refund_pending',
  'partially_refunded',
  'refunded',
  'disputed',
  'lost',
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
export interface PaymentDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  orderId: Types.ObjectId;
  provider: string;
  providerPaymentId: string;
  amountPaise: StoredMoney;
  currency: string;
  method?: string;
  status: PaymentStatus;
  /** State to return to when a refund fails or a dispute is won (SM-009). */
  priorStatus?: PaymentStatus;
  capturedAt?: Date;
  credited: boolean;
  /** Cumulative provider refunds (≤ captured amount). */
  refundedPaise: StoredMoney;
  /** Cumulative wallet (credit-portion) refunds (≤ the order's credit amount). */
  walletRefundedPaise: StoredMoney;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export const REFUND_STATUSES = [
  'requested',
  'approved',
  'submitted',
  'processed',
  'failed',
  'rejected',
  'external',
] as const;
export type RefundStatus = (typeof REFUND_STATUSES)[number];
export interface RefundDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  paymentId: Types.ObjectId;
  provider: string;
  providerRefundId?: string;
  walletAmountPaise: StoredMoney;
  taxAmountPaise: StoredMoney;
  providerAmountPaise: StoredMoney;
  status: RefundStatus;
  reason: string;
  requestedBy: string;
  decidedBy?: string;
  decisionReason?: string;
  failureReason?: string;
  /** 6d-B03: the provider's result disagrees with ours; an administrator must resolve the case. */
  needsReview?: boolean;
  /** R51: the provider-confirmed amount that disagreed with `providerAmountPaise`. */
  mismatch?: { providerAmountPaise: StoredMoney; detectedAt: Date; via: string };
  /** R52: start of the unresolved period (age thresholds), and when the provider got it. */
  approvedAt?: Date;
  submittedAt?: Date;
  /** R52: highest escalation reached (1 warning, 2 billing administrator, 3 high priority). */
  escalationLevel?: number;
  /** R52: next provider check (progressively less often). */
  nextCheckAt?: Date;
  /** Last recorded check outcome (history is appended only when it changes). */
  lastOutcome?: string;
  /** D-078: when the customer was told these funds are held longer than usual. */
  heldNoticeAt?: Date;
  /** R51: what a mismatch resolution really applied (the originals stay unchanged). */
  settled?: { providerAmountPaise: StoredMoney; walletDebitedPaise: StoredMoney };
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface DisputeDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  paymentId: Types.ObjectId;
  provider: string;
  providerDisputeId: string;
  amountPaise: StoredMoney;
  creditPortionPaise: StoredMoney;
  holdPaise: StoredMoney;
  status: 'open' | 'won' | 'lost';
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

// ---------------------------------------------------------------- pricing (global)

export interface PricingRate {
  category: string;
  market: string;
  providerCostMicroPaise: StoredMoney;
  sourceCurrency: string;
  sourceAmount: string;
  fxRate: string;
  fxSource?: string;
  fxDate?: Date;
}
export interface PricingVersionDoc {
  _id: Types.ObjectId;
  scope: { kind: 'global' | 'plan' | 'org'; refId?: string };
  status: 'draft' | 'verified' | 'retired';
  effectiveFrom: Date;
  rates: PricingRate[];
  markup: { type: 'fixed' | 'bps'; paise?: StoredMoney; bps?: number };
  sourceUrl?: string;
  retrievedAt?: Date;
  synthetic: boolean;
  belowCostApproved?: { by: string; reason: string };
  createdBy: string;
  verifiedBy?: string;
  verifiedAt?: Date;
  /** D-066: why prices change (shown to customers) and the urgent-exception reason, if any. */
  changeReason?: string;
  urgentReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

/** D-066: one organization's notice of a verified price change (dashboard announcement). */
export interface PriceChangeNoticeDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  pricingVersionId: Types.ObjectId;
  effectiveFrom: Date;
  /** Per category and market: price per message now and from `effectiveFrom` (paise strings). */
  /** `newPaise` absent: no longer offered (6a1-B01). */
  rows: { category: string; market: string; currentPaise?: string; newPaise?: string }[];
  reason: string;
  urgent: boolean;
  createdAt: Date;
  updatedAt: Date;
}

// ---------------------------------------------------------------- reconciliation (platform)

export const CASE_PRIORITIES = ['warning', 'billing', 'high'] as const;
export type CasePriority = (typeof CASE_PRIORITIES)[number];

/**
 * Append-only history of provider checks and escalations (R52, R53). A row is written when the
 * outcome changes, not on every poll.
 */
export interface ReconciliationEventDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  subject: { kind: 'refund' | 'order'; id: string };
  at: Date;
  via: string;
  outcome: string;
  detail?: string;
}

export interface ReconciliationCaseDoc {
  _id: Types.ObjectId;
  organizationId?: Types.ObjectId;
  kind: string;
  dedupKey: string;
  refs: Record<string, string>;
  expected?: string;
  actual?: string;
  status: 'open' | 'resolved';
  /** R52: set by age escalation. */
  priority?: CasePriority;
  notes: { at: Date; by: string; text: string }[];
  openedBy: string;
  createdAt: Date;
  updatedAt: Date;
}

/** Dev/test only: state of the mock payments provider (shared by web and worker). */
export interface MockPaymentStateDoc {
  _id: Types.ObjectId;
  kind: 'order' | 'payment' | 'refund';
  key: string;
  orderId?: string;
  ref?: string;
  data: Record<string, unknown>;
}

export interface BillingModels {
  Plan: Model<PlanDoc>;
  Subscription: Model<SubscriptionDoc>;
  Wallet: Model<WalletDoc>;
  LedgerEntry: Model<LedgerEntryDoc>;
  Reservation: Model<ReservationDoc>;
  PaymentOrder: Model<PaymentOrderDoc>;
  Payment: Model<PaymentDoc>;
  Refund: Model<RefundDoc>;
  Dispute: Model<DisputeDoc>;
  PricingVersion: Model<PricingVersionDoc>;
  ReconciliationCase: Model<ReconciliationCaseDoc>;
  MockPaymentState: Model<MockPaymentStateDoc>;
  ReconciliationEvent: Model<ReconciliationEventDoc>;
  PriceChangeNotice: Model<PriceChangeNoticeDoc>;
}

function guarded<T>(s: Schema<T>, modelName: string, collectionName: string): Schema<T> {
  s.plugin(tenantGuardPlugin, { modelName, collectionName });
  return s;
}

function planSchema() {
  const s = new Schema<PlanDoc>(
    {
      code: { type: String, required: true, match: /^[a-z0-9_-]{2,40}$/ },
      version: { type: Number, required: true },
      name: { type: String, required: true, maxlength: 80 },
      pricePaise: Money,
      period: { type: String, enum: ['month'], required: true },
      quotas: {
        users: { type: Number, required: true },
        contacts: { type: Number, required: true },
        numbers: { type: Number, required: true },
      },
      status: { type: String, enum: PLAN_STATUSES, required: true },
      provisional: { type: Boolean, required: true, default: false },
    },
    {
      timestamps: { createdAt: true, updatedAt: false },
      versionKey: false,
      strict: 'throw',
      collection: 'plans',
    },
  );
  s.index({ code: 1, version: 1 }, { unique: true });
  return s;
}

function subscriptionSchema() {
  const s = new Schema<SubscriptionDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      planId: { type: Schema.Types.ObjectId, required: true },
      planCode: { type: String, required: true },
      pricePaise: Money,
      status: { type: String, enum: SUBSCRIPTION_STATUSES, required: true },
      currentPeriodStart: { type: Date },
      currentPeriodEnd: { type: Date },
      graceEndsAt: { type: Date },
      cancelAtPeriodEnd: { type: Boolean, required: true, default: false },
      remindersSent: { type: [String], default: [] },
      version: { type: Number, required: true, default: 0 },
    },
    { ...opts, collection: 'subscriptions' },
  );
  // One live subscription per organization.
  s.index(
    { organizationId: 1 },
    {
      unique: true,
      partialFilterExpression: {
        status: { $in: ['pending_payment', 'active', 'past_due', 'suspended'] },
      },
    },
  );
  s.index({ status: 1, currentPeriodEnd: 1 });
  return guarded(s, 'Subscription', 'subscriptions');
}

function walletSchema() {
  const s = new Schema<WalletDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      currency: { type: String, enum: ['INR'], required: true, default: 'INR' },
      ...bucketFields(),
      ledgerSeq: { type: Number, required: true, default: 0 },
      lowBalanceThresholdPaise: { type: Schema.Types.BigInt, required: true, default: 20_000n }, // ₹200, D-027
      lowBalanceState: {
        type: String,
        enum: ['normal', 'alerted'],
        required: true,
        default: 'normal',
      },
      reservationsBlocked: { type: Boolean, required: true, default: false },
      version: { type: Number, required: true, default: 0 },
    },
    { ...opts, collection: 'wallets' },
  );
  s.index({ organizationId: 1 }, { unique: true });
  return guarded(s, 'Wallet', 'wallets');
}

function ledgerSchema() {
  const s = new Schema<LedgerEntryDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      walletId: { type: Schema.Types.ObjectId, required: true },
      seq: { type: Number, required: true },
      type: { type: String, required: true },
      amountPaise: Money,
      deltas: bucketFields(),
      balancesAfter: bucketFields(),
      idempotencyKey: { type: String, required: true, maxlength: 200 },
      ref: {
        kind: { type: String, required: true },
        id: { type: String, required: true },
        label: { type: String, maxlength: 120 },
      },
      actor: { type: { type: String, required: true }, id: { type: String, required: true } },
      reason: { type: String, maxlength: 500 },
    },
    {
      timestamps: { createdAt: true, updatedAt: false },
      versionKey: false,
      strict: 'throw',
      collection: 'wallet_ledger',
    },
  );
  s.index({ walletId: 1, seq: 1 }, { unique: true });
  s.index({ walletId: 1, idempotencyKey: 1 }, { unique: true }); // BILLING_DESIGN §1.4
  s.index({ organizationId: 1, createdAt: -1 });
  s.index({ organizationId: 1, type: 1, createdAt: -1 });
  blockNonInserts(s, 'wallet_ledger', INSERT_ONLY); // BR-002: append-only
  // 5e-B14: document-level writes too (save of a loaded entry, doc.deleteOne()).
  s.pre('save', function () {
    if (!this.isNew) throw new Error('wallet_ledger is insert-only');
  });
  s.pre('deleteOne', { document: true, query: false }, function () {
    throw new Error('wallet_ledger is insert-only');
  });
  return guarded(s, 'LedgerEntry', 'wallet_ledger');
}

function reservationSchema() {
  const s = new Schema<ReservationDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      walletId: { type: Schema.Types.ObjectId, required: true },
      kind: { type: String, enum: ['single', 'campaign'], required: true },
      ref: { kind: { type: String, required: true }, id: { type: String, required: true } },
      totalPaise: Money,
      heldPaise: Money,
      settledLinePaise: Money,
      releasedPaise: Money,
      returnedPaise: Money,
      pendingReconciliationPaise: Money,
      lineCount: { type: Number, required: true },
      openLineCount: { type: Number, required: true },
      status: { type: String, enum: ['active', 'closed'], required: true },
      idempotencyKey: { type: String, required: true, maxlength: 200 },
      line: {
        type: new Schema<ReservationLine>(
          {
            status: { type: String, enum: LINE_STATUSES, required: true },
            amountPaise: Money,
            generation: { type: Number, required: true, default: 0 },
            category: { type: String, required: true },
            market: { type: String, required: true },
            pricingVersionId: { type: Schema.Types.ObjectId, required: true },
            unitPriceMicroPaise: Money,
            deadlineAt: { type: Date, required: true },
            settledPaise: { type: Schema.Types.BigInt },
            messageId: { type: String },
            escalatedAt: { type: Date },
            uncertainSince: { type: Date },
            heldNoticeAt: { type: Date },
          },
          { _id: false, strict: 'throw' },
        ),
      },
      version: { type: Number, required: true, default: 0 },
    },
    { ...opts, collection: 'reservations' },
  );
  s.index({ organizationId: 1, idempotencyKey: 1 }, { unique: true });
  s.index({ organizationId: 1, status: 1 });
  s.index({ 'line.deadlineAt': 1 }, { partialFilterExpression: { status: 'active' } });
  return guarded(s, 'Reservation', 'reservations');
}

function paymentOrderSchema() {
  const s = new Schema<PaymentOrderDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      purpose: { type: String, enum: ['recharge', 'subscription'], required: true },
      clientRequestKey: { type: String, required: true, maxlength: 64 },
      provider: { type: String, required: true },
      providerOrderId: { type: String },
      creditAmountPaise: Money,
      taxAmountPaise: Money,
      taxRateBps: { type: Number, required: true },
      totalPaise: Money,
      currency: { type: String, enum: ['INR'], required: true, default: 'INR' },
      status: { type: String, enum: ORDER_STATUSES, required: true },
      subscriptionId: { type: Schema.Types.ObjectId },
      createdBy: { type: String, required: true },
      expiresAt: { type: Date, required: true },
      sweepAt: { type: Date, required: true },
      lastCheckedAt: { type: Date },
      creditedPaymentId: { type: Schema.Types.ObjectId },
      creditedAt: { type: Date },
      checkFailures: { type: Number },
      lastOutcome: { type: String, maxlength: 60 },
      version: { type: Number, required: true, default: 0 },
    },
    { ...opts, collection: 'payment_orders' },
  );
  s.index(
    { provider: 1, providerOrderId: 1 },
    { unique: true, partialFilterExpression: { providerOrderId: { $type: 'string' } } },
  );
  s.index({ organizationId: 1, clientRequestKey: 1 }, { unique: true }); // FS-44
  s.index({ status: 1, sweepAt: 1 });
  s.index({ organizationId: 1, createdAt: -1 });
  return guarded(s, 'PaymentOrder', 'payment_orders');
}

function paymentSchema() {
  const s = new Schema<PaymentDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      orderId: { type: Schema.Types.ObjectId, required: true },
      provider: { type: String, required: true },
      providerPaymentId: { type: String, required: true },
      amountPaise: Money,
      currency: { type: String, required: true },
      method: { type: String, maxlength: 30 },
      status: { type: String, enum: PAYMENT_STATUSES, required: true },
      priorStatus: { type: String, enum: PAYMENT_STATUSES },
      capturedAt: { type: Date },
      credited: { type: Boolean, required: true, default: false },
      refundedPaise: Money,
      walletRefundedPaise: Money,
      version: { type: Number, required: true, default: 0 },
    },
    { ...opts, collection: 'payments' },
  );
  s.index({ provider: 1, providerPaymentId: 1 }, { unique: true }); // BILL-012
  s.index({ organizationId: 1, orderId: 1 });
  s.index({ organizationId: 1, createdAt: -1 });
  return guarded(s, 'Payment', 'payments');
}

function refundSchema() {
  const s = new Schema<RefundDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      paymentId: { type: Schema.Types.ObjectId, required: true },
      provider: { type: String, required: true },
      providerRefundId: { type: String },
      walletAmountPaise: Money,
      taxAmountPaise: Money,
      providerAmountPaise: Money,
      status: { type: String, enum: REFUND_STATUSES, required: true },
      reason: { type: String, required: true, maxlength: 500 },
      requestedBy: { type: String, required: true },
      decidedBy: { type: String },
      decisionReason: { type: String, maxlength: 500 },
      failureReason: { type: String, maxlength: 300 },
      needsReview: { type: Boolean },
      mismatch: {
        type: new Schema(
          {
            providerAmountPaise: { type: Schema.Types.BigInt, required: true },
            detectedAt: { type: Date, required: true },
            via: { type: String, required: true },
          },
          { _id: false, strict: 'throw' },
        ),
      },
      approvedAt: { type: Date },
      submittedAt: { type: Date },
      escalationLevel: { type: Number },
      nextCheckAt: { type: Date },
      lastOutcome: { type: String, maxlength: 60 },
      heldNoticeAt: { type: Date },
      settled: {
        type: new Schema(
          {
            providerAmountPaise: { type: Schema.Types.BigInt, required: true },
            walletDebitedPaise: { type: Schema.Types.BigInt, required: true },
          },
          { _id: false, strict: 'throw' },
        ),
      },
      version: { type: Number, required: true, default: 0 },
    },
    { ...opts, collection: 'refunds' },
  );
  s.index(
    { provider: 1, providerRefundId: 1 },
    { unique: true, partialFilterExpression: { providerRefundId: { $type: 'string' } } },
  );
  // One open refund per payment (SM-009).
  s.index(
    { paymentId: 1 },
    {
      unique: true,
      partialFilterExpression: { status: { $in: ['requested', 'approved', 'submitted'] } },
    },
  );
  s.index({ organizationId: 1, status: 1 });
  // 6d: refund sweeper (submitted refunds checked against the provider).
  s.index(
    { updatedAt: 1 },
    { partialFilterExpression: { status: 'submitted' }, name: 'refund_sweep' },
  );
  return guarded(s, 'Refund', 'refunds');
}

function disputeSchema() {
  const s = new Schema<DisputeDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      paymentId: { type: Schema.Types.ObjectId, required: true },
      provider: { type: String, required: true },
      providerDisputeId: { type: String, required: true },
      amountPaise: Money,
      creditPortionPaise: Money,
      holdPaise: Money,
      status: { type: String, enum: ['open', 'won', 'lost'], required: true },
      version: { type: Number, required: true, default: 0 },
    },
    { ...opts, collection: 'disputes' },
  );
  s.index({ provider: 1, providerDisputeId: 1 }, { unique: true });
  s.index({ organizationId: 1, status: 1 });
  return guarded(s, 'Dispute', 'disputes');
}

function priceChangeNoticeSchema() {
  const s = new Schema<PriceChangeNoticeDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      pricingVersionId: { type: Schema.Types.ObjectId, required: true },
      effectiveFrom: { type: Date, required: true },
      rows: [
        {
          _id: false,
          category: { type: String, required: true, maxlength: 20 },
          market: { type: String, required: true, maxlength: 8 },
          currentPaise: { type: String, maxlength: 20 },
          newPaise: { type: String, maxlength: 20 },
        },
      ],
      reason: { type: String, required: true, maxlength: 500 },
      urgent: { type: Boolean, required: true },
    },
    { ...opts, collection: 'price_change_notices' },
  );
  s.index({ organizationId: 1, pricingVersionId: 1 }, { unique: true });
  s.index({ organizationId: 1, effectiveFrom: -1 });
  return guarded(s, 'PriceChangeNotice', 'price_change_notices');
}

function pricingVersionSchema() {
  const s = new Schema<PricingVersionDoc>(
    {
      scope: {
        kind: { type: String, enum: ['global', 'plan', 'org'], required: true },
        refId: { type: String },
      },
      status: { type: String, enum: ['draft', 'verified', 'retired'], required: true },
      effectiveFrom: { type: Date, required: true },
      rates: {
        type: [
          new Schema<PricingRate>(
            {
              category: { type: String, required: true },
              market: { type: String, required: true, match: /^[A-Z]{2}$|^OTHER$/ },
              providerCostMicroPaise: Money,
              sourceCurrency: { type: String, required: true, match: /^[A-Z]{3}$/ },
              sourceAmount: { type: String, required: true },
              fxRate: { type: String, required: true },
              fxSource: { type: String, maxlength: 200 },
              fxDate: { type: Date },
            },
            { _id: false, strict: 'throw' },
          ),
        ],
        required: true,
      },
      markup: {
        type: { type: String, enum: ['fixed', 'bps'], required: true },
        paise: { type: Schema.Types.BigInt },
        bps: { type: Number },
      },
      sourceUrl: { type: String, maxlength: 500 },
      retrievedAt: { type: Date },
      synthetic: { type: Boolean, required: true, default: false },
      belowCostApproved: { by: { type: String }, reason: { type: String, maxlength: 500 } },
      createdBy: { type: String, required: true },
      verifiedBy: { type: String },
      verifiedAt: { type: Date },
      changeReason: { type: String, maxlength: 500 },
      urgentReason: { type: String, maxlength: 500 },
    },
    { ...opts, collection: 'pricing_versions' },
  );
  s.index({ 'scope.kind': 1, 'scope.refId': 1, status: 1, effectiveFrom: -1 });
  // Exactly one verified version per scope and effective date (BILL-022).
  s.index(
    { 'scope.kind': 1, 'scope.refId': 1, effectiveFrom: 1 },
    { unique: true, partialFilterExpression: { status: 'verified' } },
  );
  return s;
}

function reconciliationCaseSchema() {
  const s = new Schema<ReconciliationCaseDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId },
      kind: { type: String, required: true },
      dedupKey: { type: String, required: true },
      refs: { type: Schema.Types.Mixed, default: {} },
      expected: { type: String, maxlength: 200 },
      actual: { type: String, maxlength: 200 },
      status: { type: String, enum: ['open', 'resolved'], required: true },
      priority: { type: String, enum: CASE_PRIORITIES },
      notes: {
        type: [{ at: Date, by: String, text: { type: String, maxlength: 1000 } }],
        default: [],
      },
      openedBy: { type: String, required: true },
    },
    { ...opts, collection: 'reconciliation_cases' },
  );
  s.index({ dedupKey: 1 }, { unique: true });
  s.index({ status: 1, kind: 1, createdAt: -1 });
  s.index({ organizationId: 1, status: 1 });
  return s;
}

function reconciliationEventSchema() {
  const s = new Schema<ReconciliationEventDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      subject: {
        kind: { type: String, enum: ['refund', 'order'], required: true },
        id: { type: String, required: true },
      },
      at: { type: Date, required: true },
      via: { type: String, required: true, maxlength: 40 },
      outcome: { type: String, required: true, maxlength: 60 },
      detail: { type: String, maxlength: 300 },
    },
    { versionKey: false, strict: 'throw', collection: 'reconciliation_events' },
  );
  s.index({ organizationId: 1, 'subject.kind': 1, 'subject.id': 1, at: 1 });
  blockNonInserts(s, 'reconciliation_events', INSERT_ONLY);
  s.pre('save', function () {
    if (!this.isNew) throw new Error('reconciliation_events is insert-only');
  });
  return guarded(s, 'ReconciliationEvent', 'reconciliation_events');
}

function mockPaymentStateSchema() {
  const s = new Schema<MockPaymentStateDoc>(
    {
      kind: { type: String, enum: ['order', 'payment', 'refund'], required: true },
      key: { type: String, required: true },
      orderId: { type: String },
      ref: { type: String },
      data: { type: Schema.Types.Mixed, required: true },
    },
    { versionKey: false, strict: 'throw', collection: 'mock_payment_state' },
  );
  s.index({ kind: 1, key: 1 }, { unique: true });
  s.index({ kind: 1, orderId: 1 });
  s.index({ kind: 1, ref: 1 });
  return s;
}

export function registerBillingModels(conn: Connection): BillingModels {
  const get = <T>(name: string, schema: () => Schema<T>): Model<T> =>
    (conn.models[name] as Model<T> | undefined) ?? conn.model<T>(name, schema());
  return {
    Plan: get('Plan', planSchema),
    Subscription: get('Subscription', subscriptionSchema),
    Wallet: get('Wallet', walletSchema),
    LedgerEntry: get('LedgerEntry', ledgerSchema),
    Reservation: get('Reservation', reservationSchema),
    PaymentOrder: get('PaymentOrder', paymentOrderSchema),
    Payment: get('Payment', paymentSchema),
    Refund: get('Refund', refundSchema),
    Dispute: get('Dispute', disputeSchema),
    PricingVersion: get('PricingVersion', pricingVersionSchema),
    ReconciliationCase: get('ReconciliationCase', reconciliationCaseSchema),
    MockPaymentState: get('MockPaymentState', mockPaymentStateSchema),
    ReconciliationEvent: get('ReconciliationEvent', reconciliationEventSchema),
    PriceChangeNotice: get('PriceChangeNotice', priceChangeNoticeSchema),
  };
}

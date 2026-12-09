import { isDuplicateKeyError, withTxn } from '@spectra/database';
import { postAll, PostingError, type Balances, type Op, type Posting } from '@spectra/billing-math';
import type { PaymentsProvider } from '@spectra/payments';
import { AppError } from '@spectra/shared-types';
import type { ClientSession, Connection, Model, Types } from 'mongoose';
import type { Actor, RequestContext } from '../context';
import { enqueue, type OutboxModel } from '../jobs/outbox';
import type { CoreModels } from '../models';
import type { SecretBox } from '../secret-box';
import type { WebhookEventDoc } from '../whatsapp/models';
import type { BillingModels, BucketMoney, WalletDoc } from './models';

/**
 * Wallet posting (BILL-010, BR-001/002/029, BILLING_DESIGN §1–2). The wallet document is the
 * serialization point: every money transaction reads it inside the transaction, appends ledger
 * entries with consecutive `seq`, and writes the final balances with a `{_id, version}` match.
 * Concurrent writers conflict (MongoDB write conflict → `withTxn` retries) instead of interleaving.
 * Idempotency is the unique `{walletId, idempotencyKey}` index: a replay fails the insert, the
 * transaction aborts, and the caller treats it as already applied.
 */

export interface BillingConfig {
  /** GST on recharges and subscription payments (BR-023). PLACEHOLDER, NEEDS LEGAL REVIEW. */
  gstRateBps: number;
  rechargeMinPaise: bigint;
  rechargeMaxPaise: bigint;
  /** R1 plan price (BILL-001, PROVISIONAL). */
  planPricePaise: bigint;
  allowSyntheticPricing: boolean;
  production: boolean;
  /** Verifies provider webhooks (and signs mock deliveries). */
  webhookSecret: string;
  /** Razorpay key secret: verifies the checkout callback signature (a hint only, BILL-011). */
  checkoutKeySecret?: string;
  /** D-066: advance notice before a verified price change takes effect (default 7 days). */
  priceChangeNoticeMs?: number;
  /** R52 / D-078: internal escalation ages and the held-funds notice age (defaults apply). */
  monitoring?: Partial<MonitoringConfig>;
}

/**
 * Internal thresholds, not provider settlement promises. Razorpay documents about 5–7 working days
 * for a normal refund to reach the customer (PROVIDER_FACTS P13).
 */
export interface MonitoringConfig {
  refundWarnMs: number;
  refundEscalateMs: number;
  refundUrgentMs: number;
  /** Customers are told about funds held longer than this. */
  heldFundsNoticeMs: number;
}

const HOUR_MS = 3600_000;
export const DEFAULT_MONITORING: Readonly<MonitoringConfig> = {
  refundWarnMs: 24 * HOUR_MS,
  refundEscalateMs: 72 * HOUR_MS,
  refundUrgentMs: 168 * HOUR_MS,
  heldFundsNoticeMs: 24 * HOUR_MS,
};

export function monitoringOf(config: BillingConfig): MonitoringConfig {
  return { ...DEFAULT_MONITORING, ...config.monitoring };
}

export interface BillingDeps {
  conn: Connection;
  core: CoreModels;
  billing: BillingModels;
  outbox: OutboxModel;
  webhooks: Model<WebhookEventDoc>;
  payments: PaymentsProvider;
  box: SecretBox;
  now: () => Date;
  config: BillingConfig;
  /** Called inside the settlement transaction with the amount charged for a single send (5i-B04). */
  onLineSettled?: (
    session: ClientSession,
    organizationId: Types.ObjectId,
    messageId: string,
    chargedPaise: bigint,
  ) => Promise<void>;
  /** Called inside the expiry transaction when a single-send line is released by deadline. */
  onLineExpired?: (
    session: ClientSession,
    organizationId: Types.ObjectId,
    messageId: string,
    wasUnknown: boolean,
  ) => Promise<void>;
  /**
   * 6c-F4 (D-070): called inside the expiry transaction for a held single-send line. Returns true
   * (and marks the message `unknown`) when the send may have reached the provider, so the line is
   * escalated instead of released.
   */
  markAttemptedUnknown?: (
    session: ClientSession,
    organizationId: Types.ObjectId,
    messageId: string,
  ) => Promise<boolean>;
  log?: {
    warn(obj: object, msg: string): void;
    info(obj: object, msg: string): void;
    error(obj: object, msg: string): void;
  };
}

/** Reads a stored Int64 (BSON Long, number or bigint) as bigint. */
export function big(v: unknown): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error('stored money is not a safe integer');
    return BigInt(v);
  }
  if (v && typeof v === 'object' && typeof (v as { toBigInt?: unknown }).toBigInt === 'function') {
    return (v as { toBigInt(): bigint }).toBigInt();
  }
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
  if (v === undefined || v === null) return 0n;
  throw new Error('unreadable money value');
}

export function balancesOf(w: BucketMoney): Balances {
  return {
    available: big(w.available),
    reserved: big(w.reserved),
    refundPending: big(w.refundPending),
    dispute: big(w.dispute),
    outstanding: big(w.outstanding),
  };
}

export function actorRef(actor: Actor): { type: string; id: string } {
  return actor.kind === 'system'
    ? { type: 'system', id: actor.job }
    : { type: actor.kind, id: actor.userId };
}

/** Creates the organization's wallet on first use (zero balances). */
export async function ensureWallet(deps: BillingDeps, organizationId: Types.ObjectId) {
  await deps.billing.Wallet.updateOne(
    { organizationId },
    {
      $setOnInsert: {
        currency: 'INR',
        available: 0n,
        reserved: 0n,
        refundPending: 0n,
        dispute: 0n,
        outstanding: 0n,
        ledgerSeq: 0,
        lowBalanceThresholdPaise: 20_000n,
        lowBalanceState: 'normal',
        reservationsBlocked: false,
        version: 0,
      },
    },
    { upsert: true },
  );
}

export async function loadWallet(
  deps: BillingDeps,
  organizationId: Types.ObjectId,
  session: ClientSession,
): Promise<WalletDoc> {
  const w = await deps.billing.Wallet.findOne({ organizationId }, null, { session }).lean();
  if (!w) throw new AppError('NOT_FOUND', 'Wallet not found');
  return w;
}

export interface PostMeta {
  /** Unique per wallet; follow-up entries (outstanding rule) get suffixed keys. */
  idempotencyKey: string;
  ref: { kind: string; id: string; label?: string };
  ctx: RequestContext;
  reason?: string;
}

export interface PostResult {
  postings: Posting[];
  after: Balances;
  firstSeq: number;
  wallet: WalletDoc;
}

/** Thrown inside a transaction when the idempotency key was already used (already applied). */
export class AlreadyApplied extends Error {
  constructor() {
    super('already applied');
    this.name = 'AlreadyApplied';
  }
}

export function isLedgerReplay(err: unknown): boolean {
  if (err instanceof AlreadyApplied) return true;
  if (!isDuplicateKeyError(err)) return false;
  const pattern = (err as { keyPattern?: Record<string, unknown> }).keyPattern;
  return !!pattern && 'idempotencyKey' in pattern && 'walletId' in pattern;
}

const toStored = (b: Balances) => ({
  available: b.available,
  reserved: b.reserved,
  refundPending: b.refundPending,
  dispute: b.dispute,
  outstanding: b.outstanding,
});

/**
 * Posts `ops` to the wallet inside the caller's transaction (the wallet must have been read in
 * the same session). Posting errors become business errors with no state change.
 */
export async function postInTxn(
  deps: BillingDeps,
  session: ClientSession,
  wallet: WalletDoc,
  ops: readonly Op[],
  meta: PostMeta,
): Promise<PostResult> {
  if (ops.length !== 1) {
    // Several ops under one key would share follow-up keys; use postItemsInTxn instead.
    return postItemsInTxn(
      deps,
      session,
      wallet,
      ops.map((op, i) => ({
        op,
        idempotencyKey: i === 0 ? meta.idempotencyKey : `${meta.idempotencyKey}@${i}`,
        ref: meta.ref,
      })),
      meta.ctx,
      meta.reason,
    );
  }
  return postItemsInTxn(
    deps,
    session,
    wallet,
    [{ op: ops[0]!, idempotencyKey: meta.idempotencyKey, ref: meta.ref }],
    meta.ctx,
    meta.reason,
  );
}

export interface PostItem {
  op: Op;
  /** Unique per wallet (e.g. `settle:{messageId}`); outstanding follow-ups get `#i:TYPE`. */
  idempotencyKey: string;
  ref: { kind: string; id: string; label?: string };
}

/**
 * Posts several independently keyed items in one transaction (batched settlement and releases,
 * BILLING_DESIGN §5.1): one ledger entry per item (plus outstanding-rule follow-ups) and a
 * single version-matched wallet update.
 */
export async function postItemsInTxn(
  deps: BillingDeps,
  session: ClientSession,
  wallet: WalletDoc,
  items: readonly PostItem[],
  ctx: RequestContext,
  reason?: string,
): Promise<PostResult> {
  const before = balancesOf(wallet);
  const postings: { p: Posting; key: string; ref: PostItem['ref'] }[] = [];
  let cur = before;
  try {
    for (const item of items) {
      const r = postAll(cur, [item.op]);
      r.postings.forEach((p, i) =>
        postings.push({
          p,
          key: i === 0 ? item.idempotencyKey : `${item.idempotencyKey}#${i}:${p.type}`,
          ref: item.ref,
        }),
      );
      cur = r.after;
    }
  } catch (err) {
    if (err instanceof PostingError) {
      if (err.code === 'INSUFFICIENT_FUNDS')
        throw new AppError('INSUFFICIENT_FUNDS', 'Not enough balance in the wallet');
      if (err.code === 'OUTSTANDING_BALANCE')
        throw new AppError('OUTSTANDING_BALANCE', 'Clear the amount owed before sending');
      throw new AppError('CONFLICT', 'This billing operation is not possible right now');
    }
    throw err;
  }
  const result = { postings: postings.map((x) => x.p), after: cur };
  const meta = { ctx, ...(reason ? { reason } : {}) };
  const actor = actorRef(meta.ctx.actor);
  const firstSeq = wallet.ledgerSeq + 1;
  const now = deps.now();
  const docs = postings.map(({ p, key, ref }, i) => ({
    organizationId: wallet.organizationId,
    walletId: wallet._id,
    seq: firstSeq + i,
    type: p.type,
    amountPaise: p.amount,
    deltas: toStored(p.deltas),
    balancesAfter: toStored(p.after),
    idempotencyKey: key,
    ref,
    actor,
    ...(meta.reason ? { reason: meta.reason.slice(0, 500) } : {}),
    createdAt: now,
  }));
  if (docs.length === 0) return { ...result, firstSeq, wallet };
  await deps.billing.LedgerEntry.insertMany(docs, { session, ordered: true });

  // BILL-017: one alert per downward crossing of the threshold; reset when back above it.
  const threshold = big(wallet.lowBalanceThresholdPaise);
  let lowBalanceState = wallet.lowBalanceState;
  if (
    result.after.available < threshold &&
    before.available >= threshold &&
    lowBalanceState === 'normal'
  ) {
    lowBalanceState = 'alerted';
    await enqueue(
      deps.outbox,
      session,
      {
        type: 'billing.notify',
        organizationId: wallet.organizationId,
        dedupKey: `lowbal:${wallet._id.toString()}:${firstSeq}`,
        payload: {
          organizationId: wallet.organizationId.toString(),
          kind: 'low_balance',
          availablePaise: result.after.available.toString(),
        },
      },
      now,
    );
  } else if (result.after.available >= threshold && lowBalanceState === 'alerted') {
    lowBalanceState = 'normal';
  }

  const updated = await deps.billing.Wallet.findOneAndUpdate(
    { _id: wallet._id, organizationId: wallet.organizationId, version: wallet.version },
    {
      $set: {
        ...toStored(result.after),
        ledgerSeq: wallet.ledgerSeq + docs.length,
        lowBalanceState,
        version: wallet.version + 1,
      },
    },
    { session, returnDocument: 'after' },
  ).lean();
  if (!updated) throw new AppError('CONFLICT', 'Wallet changed concurrently; try again');
  return { ...result, firstSeq, wallet: updated };
}

/**
 * Money transactions retry write conflicts longer than the default: the wallet document is a hot
 * serialization point, so bursts of concurrent sends on one wallet conflict by design (BR-001).
 */
export const MONEY_TXN = { maxAttempts: 25, baseBackoffMs: 10, maxBackoffMs: 250 } as const;

export function moneyTxn<T>(
  deps: Pick<BillingDeps, 'conn'>,
  fn: (session: ClientSession) => Promise<T>,
) {
  return withTxn(deps.conn, fn, MONEY_TXN);
}

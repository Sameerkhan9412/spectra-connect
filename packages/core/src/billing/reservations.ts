import { trusted } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import type { ClientSession, Types } from 'mongoose';
import {
  currentContext,
  runWithContext,
  systemTenantContext,
  type RequestContext,
} from '../context';
import { openCase } from './cases';
import type { ReservationDoc } from './models';
import { priceFromVersion, resolvePricingVersion } from './pricing';
import { big, isLedgerReplay, loadWallet, postInTxn, type BillingDeps, moneyTxn } from './wallet';

/**
 * Single-send reservations (BILL-013/014/016/029, SM-003, BILLING_DESIGN §4.4–§5). Every
 * non-campaign send reserves its own line in the same transaction as its message and outbox
 * record (T3); campaign reservations (§4.1, many lines) arrive with campaigns in 5f and reuse the
 * same posting rules. A zero price records an explicit zero reservation so every send has the
 * same lifecycle.
 *
 * Line lifecycle: held → (pending_reconciliation) → settled | released. Keys:
 * `reserve:{key}` · `release:{reservationId}:{generation}` · `settle:{messageId}` ·
 * `reverse:{messageId}`.
 */

export const DELIVERY_WAIT_MS = 30 * 24 * 3600 * 1000; // BILL-016 [PROVISIONAL]
export const RECONCILIATION_WINDOW_MS = 72 * 3600 * 1000; // D-027 [PROVISIONAL]

export interface ReserveInput {
  organizationId: Types.ObjectId;
  ref: { kind: string; id: string };
  category: string;
  market: string;
  idempotencyKey: string;
  planCode?: string;
}

/** T3 part: reserve one line inside the caller's transaction. */
export async function reserveSingleInTxn(
  deps: BillingDeps,
  session: ClientSession,
  ctx: RequestContext,
  input: ReserveInput,
): Promise<{ reservationId: Types.ObjectId; pricePaise: bigint; synthetic: boolean }> {
  const now = deps.now();
  const version = await resolvePricingVersion(deps, {
    organizationId: input.organizationId,
    ...(input.planCode ? { planCode: input.planCode } : {}),
    at: now,
  });
  if (!version)
    throw new AppError('CONFLICT', 'Message pricing is not configured yet', {
      reason: 'no_pricing',
    });
  const price = priceFromVersion(version, input.category, input.market);
  const wallet = await loadWallet(deps, input.organizationId, session);
  if (wallet.reservationsBlocked) {
    throw new AppError('SUBSCRIPTION_INACTIVE', 'Sending is blocked for this organization');
  }
  if (big(wallet.outstanding) > 0n) {
    throw new AppError('OUTSTANDING_BALANCE', 'Clear the amount owed before sending');
  }
  if (price.pricePaise > 0n) {
    await postInTxn(deps, session, wallet, [{ type: 'RESERVE', amount: price.pricePaise }], {
      idempotencyKey: `reserve:${input.idempotencyKey}`,
      ref: { kind: input.ref.kind, id: input.ref.id, label: 'Reserved for a message' },
      ctx,
    });
  }
  const [r] = await deps.billing.Reservation.create(
    [
      {
        organizationId: input.organizationId,
        walletId: wallet._id,
        kind: 'single',
        ref: input.ref,
        totalPaise: price.pricePaise,
        heldPaise: price.pricePaise,
        settledLinePaise: 0n,
        releasedPaise: 0n,
        returnedPaise: 0n,
        pendingReconciliationPaise: 0n,
        lineCount: 1,
        openLineCount: 1,
        status: 'active',
        idempotencyKey: input.idempotencyKey,
        line: {
          status: 'held',
          amountPaise: price.pricePaise,
          generation: 0,
          category: input.category,
          market: input.market,
          pricingVersionId: price.pricingVersionId,
          unitPriceMicroPaise: price.unitPriceMicroPaise,
          deadlineAt: new Date(now.getTime() + DELIVERY_WAIT_MS),
        },
      },
    ],
    { session },
  );
  return { reservationId: r!._id, pricePaise: price.pricePaise, synthetic: price.synthetic };
}

export type LineOutcome =
  | { kind: 'release'; reason: string }
  | { kind: 'settle'; messageId: string; providerCategory?: string }
  | { kind: 'pending_reconciliation' };

async function loadReservation(
  deps: BillingDeps,
  organizationId: Types.ObjectId,
  reservationId: Types.ObjectId,
  session: ClientSession,
): Promise<ReservationDoc & { line: NonNullable<ReservationDoc['line']> }> {
  const r = await deps.billing.Reservation.findOne({ _id: reservationId, organizationId }, null, {
    session,
  }).lean();
  if (!r?.line) throw new AppError('NOT_FOUND', 'Reservation not found');
  return r as ReservationDoc & { line: NonNullable<ReservationDoc['line']> };
}

/**
 * Moves the single line of a reservation (inside the caller's transaction). Returns false when the
 * line is not in a state that allows the outcome (already closed): callers treat that as done.
 */
export async function applyLineOutcomeInTxn(
  deps: BillingDeps,
  session: ClientSession,
  ctx: RequestContext,
  organizationId: Types.ObjectId,
  reservationId: Types.ObjectId,
  outcome: LineOutcome,
  /** 5e-B08: only act when the line's deadline (re-read in this transaction) is due. */
  opts: { dueBy?: Date } = {},
): Promise<boolean> {
  const r = await loadReservation(deps, organizationId, reservationId, session);
  const line = r.line;
  const open = line.status === 'held' || line.status === 'pending_reconciliation';
  if (!open) return false;
  if (opts.dueBy && line.deadlineAt.getTime() > opts.dueBy.getTime()) return false;
  const amount = big(line.amountPaise);
  const now = deps.now();
  const wasPending = line.status === 'pending_reconciliation';
  const set: Record<string, unknown> = {};
  if (outcome.kind === 'pending_reconciliation') {
    if (line.status !== 'held') return false;
    set['line.status'] = 'pending_reconciliation';
    set['line.deadlineAt'] = new Date(now.getTime() + RECONCILIATION_WINDOW_MS);
    set.pendingReconciliationPaise = big(r.pendingReconciliationPaise) + amount;
  } else {
    const wallet = await loadWallet(deps, organizationId, session);
    if (outcome.kind === 'release') {
      if (amount > 0n) {
        await postInTxn(deps, session, wallet, [{ type: 'RELEASE', amount }], {
          idempotencyKey: `release:${r._id.toString()}:${line.generation}`,
          ref: { kind: r.ref.kind, id: r.ref.id, label: 'Released' },
          ctx,
          reason: outcome.reason,
        });
      }
      set['line.status'] = 'released';
      set.releasedPaise = big(r.releasedPaise) + amount;
    } else {
      // BR-025: the provider-reported category is authoritative, priced from the snapshot version.
      let p = amount;
      const category = outcome.providerCategory ?? line.category;
      if (category !== line.category) {
        const version = await deps.billing.PricingVersion.findById(line.pricingVersionId).lean();
        if (!version) throw new AppError('INTERNAL', 'Snapshot pricing version missing');
        try {
          p = priceFromVersion(version, category, line.market).pricePaise;
        } catch (err) {
          if (!(err instanceof AppError) || err.details?.reason !== 'no_price') throw err;
          // 5e-B15: the snapshot has no price for the billed category. Charge the reserved amount
          // (never leave a billable message unbilled) and open a case for the difference.
          await openCase(
            deps,
            {
              kind: 'settle_category_unpriced',
              dedupKey: `settle_category_unpriced:${outcome.messageId}`,
              organizationId,
              refs: { reservationId: r._id.toString(), category, market: line.market },
              openedBy: 'billing-settlement',
            },
            session,
          );
        }
      }
      if (p > 0n || amount > 0n) {
        await postInTxn(deps, session, wallet, [{ type: 'SETTLE', price: p, line: amount }], {
          idempotencyKey: `settle:${outcome.messageId}`,
          ref: { kind: r.ref.kind, id: r.ref.id, label: 'Charged for a message' },
          ctx,
        });
      }
      set['line.status'] = 'settled';
      set['line.settledPaise'] = p;
      set['line.messageId'] = outcome.messageId;
      await deps.onLineSettled?.(session, organizationId, outcome.messageId, p);
      if (category !== line.category) set['line.category'] = category;
      set.settledLinePaise = big(r.settledLinePaise) + amount;
      set.returnedPaise = big(r.returnedPaise) + (amount > p ? amount - p : 0n);
    }
    set.heldPaise = big(r.heldPaise) - amount;
    if (wasPending) set.pendingReconciliationPaise = big(r.pendingReconciliationPaise) - amount;
    set.openLineCount = 0;
    set.status = 'closed';
  }
  const res = await deps.billing.Reservation.updateOne(
    { _id: r._id, organizationId, version: r.version, 'line.status': line.status },
    { $set: { ...set, version: r.version + 1 } },
    { session },
  );
  if (res.modifiedCount !== 1) throw new AppError('CONFLICT', 'Reservation changed concurrently');
  return true;
}

/**
 * BILL-016 late billable event after the line was released: settle once from available (or owed)
 * with the snapshot price. Same key as a normal settlement, so it happens at most once.
 */
export async function lateSettleInTxn(
  deps: BillingDeps,
  session: ClientSession,
  ctx: RequestContext,
  organizationId: Types.ObjectId,
  reservationId: Types.ObjectId,
  messageId: string,
  providerCategory?: string,
): Promise<boolean> {
  const r = await loadReservation(deps, organizationId, reservationId, session);
  if (r.line.status !== 'released') return false;
  const version = await deps.billing.PricingVersion.findById(r.line.pricingVersionId).lean();
  if (!version) throw new AppError('INTERNAL', 'Snapshot pricing version missing');
  // 5g-B07: no rate for the billed category → charge the line's category and open a case.
  let p: bigint;
  try {
    p = priceFromVersion(version, providerCategory ?? r.line.category, r.line.market).pricePaise;
  } catch (err) {
    if (!(err instanceof AppError) || err.details?.reason !== 'no_price') throw err;
    p = priceFromVersion(version, r.line.category, r.line.market).pricePaise;
    await openCase(
      deps,
      {
        kind: 'settle_category_unpriced',
        dedupKey: `settle_category_unpriced:${messageId}`,
        organizationId,
        refs: {
          reservationId: r._id.toString(),
          category: providerCategory ?? '',
          market: r.line.market,
        },
        openedBy: 'billing-settlement',
      },
      session,
    );
  }
  if (p === 0n) return false;
  const wallet = await loadWallet(deps, organizationId, session);
  await postInTxn(deps, session, wallet, [{ type: 'SETTLE', price: p, line: 0n }], {
    idempotencyKey: `settle:${messageId}`,
    ref: { kind: r.ref.kind, id: r.ref.id, label: 'Charged for a message (late)' },
    ctx,
  });
  // 5e-B07: record the late charge on the line so it can be reversed later.
  await deps.billing.Reservation.updateOne(
    { _id: r._id, organizationId, version: r.version, 'line.status': 'released' },
    { $set: { 'line.settledPaise': p, 'line.messageId': messageId, version: r.version + 1 } },
    { session },
  );
  await deps.onLineSettled?.(session, organizationId, messageId, p);
  return true;
}

/** BR-025: provider-confirmed non-billability after settlement → compensating entry. */
export async function reverseSettlementInTxn(
  deps: BillingDeps,
  session: ClientSession,
  ctx: RequestContext,
  organizationId: Types.ObjectId,
  reservationId: Types.ObjectId,
  messageId: string,
): Promise<boolean> {
  const r = await loadReservation(deps, organizationId, reservationId, session);
  const p = big(r.line.settledPaise);
  const charged = r.line.status === 'settled' || r.line.status === 'released'; // late settle
  if (!charged || p === 0n || r.line.messageId !== messageId) return false;
  const wallet = await loadWallet(deps, organizationId, session);
  await postInTxn(deps, session, wallet, [{ type: 'SETTLEMENT_REVERSAL', amount: p }], {
    idempotencyKey: `reverse:${messageId}`,
    ref: { kind: r.ref.kind, id: r.ref.id, label: 'Charge reversed' },
    ctx,
  });
  // SM-003 / 5e-B07: the line ends as `reversed` (reservation counters are already closed).
  await deps.billing.Reservation.updateOne(
    { _id: r._id, organizationId, version: r.version },
    { $set: { 'line.status': 'reversed', version: r.version + 1 } },
    { session },
  );
  return true;
}

/** Convenience wrapper: one outcome in its own transaction, idempotent. */
export async function applyLineOutcome(
  deps: BillingDeps,
  organizationId: Types.ObjectId,
  reservationId: Types.ObjectId,
  outcome: LineOutcome,
): Promise<boolean> {
  const ctx = currentContext();
  if (!ctx?.tenant || !ctx.tenant.organizationId.equals(organizationId)) {
    throw new AppError('FORBIDDEN', 'Wrong organization');
  }
  try {
    return await moneyTxn(deps, (session) =>
      applyLineOutcomeInTxn(deps, session, ctx, organizationId, reservationId, outcome),
    );
  } catch (err) {
    if (isLedgerReplay(err)) return false;
    throw err;
  }
}

/**
 * Deadlines (hourly job): held lines past the delivery wait and pending-reconciliation lines
 * past the window are released with a reconciliation case (BILL-016).
 */
export async function expireReservationLines(deps: BillingDeps, limit = 200) {
  const now = deps.now();
  const correlationId = `expire-lines:${now.getTime()}`;
  const due = await runWithContext(
    { actor: { kind: 'system', job: 'reconciliation' }, correlationId },
    () =>
      deps.billing.Reservation.find({
        status: 'active',
        kind: 'single',
        'line.deadlineAt': trusted({ $lte: now }) as unknown as Date,
      })
        .setOptions({ crossTenant: 'reservation deadlines' })
        .limit(limit)
        .lean(),
  );
  let released = 0;
  for (const r of due) {
    const ctx = systemTenantContext('billing-deadlines', r.organizationId, correlationId);
    const done = await runWithContext(ctx, async () => {
      try {
        return await moneyTxn(deps, async (session) => {
          const fresh = await deps.billing.Reservation.findOne(
            { _id: r._id, organizationId: r.organizationId },
            { 'line.status': 1 },
            { session },
          ).lean();
          const pending = fresh?.line?.status === 'pending_reconciliation';
          const ok = await applyLineOutcomeInTxn(
            deps,
            session,
            ctx,
            r.organizationId,
            r._id,
            {
              kind: 'release',
              reason: pending ? 'reconciliation window expired' : 'delivery wait expired',
            },
            { dueBy: now },
          );
          if (ok && r.ref.kind === 'message' && deps.onLineExpired) {
            // 5g-B06: the message follows its line (SM-002: unknown → failed_unreconciled).
            await deps.onLineExpired(session, r.organizationId, r.ref.id, pending);
          }
          if (ok) {
            await openCase(
              deps,
              {
                kind: pending ? 'unknown_outcome_expired' : 'delivery_wait_expired',
                dedupKey: `line_expired:${r._id.toString()}`,
                organizationId: r.organizationId,
                refs: { reservationId: r._id.toString(), ref: `${r.ref.kind}:${r.ref.id}` },
                openedBy: 'billing-deadlines',
              },
              session,
            );
          }
          return ok;
        });
      } catch (err) {
        if (isLedgerReplay(err)) return false;
        throw err;
      }
    });
    if (done) released++;
  }
  return { released };
}

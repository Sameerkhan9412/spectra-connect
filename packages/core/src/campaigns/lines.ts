import { Types, type ClientSession } from 'mongoose';
import { AppError } from '@spectra/shared-types';
import { resolveEscalationInTxn } from '../billing/cases';
import { queueFundsNotice } from '../billing/funds-notices';
import { priceFromVersion } from '../billing/pricing';
import { big, loadWallet, postItemsInTxn, type PostItem } from '../billing/wallet';
import type { RequestContext } from '../context';
import type { CampaignDeps } from './deps';
import type { CampaignRecipientDoc } from './models';

/**
 * Campaign reservation lines (SM-003, BILLING_DESIGN §4–§5). Each recipient embeds its line; the
 * campaign reservation keeps the aggregate counters (I5) and the wallet the bucket totals (I6).
 * Every function runs inside the caller's transaction and posts one ledger entry per line with
 * the line's own key, so batches are idempotent per line.
 */

export interface LineClose {
  recipient: CampaignRecipientDoc;
  kind: 'release' | 'settle';
  /** For settle: the message ID (key `settle:{messageId}`) and the provider category (BR-025). */
  messageId?: string;
  providerCategory?: string;
  /** CR-009: closed by an admin decision (the decision resolves its own case). */
  adminDecision?: boolean;
}

/** Closes lines (release or settle) and updates recipient lines, reservation counters and wallet. */
export async function closeLinesInTxn(
  deps: CampaignDeps,
  session: ClientSession,
  ctx: RequestContext,
  organizationId: Types.ObjectId,
  reservationId: Types.ObjectId,
  closes: readonly LineClose[],
): Promise<number> {
  if (!closes.length) return 0;
  const reservation = await deps.billing.billing.Reservation.findOne(
    { _id: reservationId, organizationId },
    null,
    { session },
  ).lean();
  if (!reservation) throw new AppError('INTERNAL', 'Campaign reservation missing');
  const versions = new Map<string, Awaited<ReturnType<typeof loadVersion>>>();
  const loadVersion = (id: Types.ObjectId) =>
    deps.billing.billing.PricingVersion.findById(id, null, { session }).lean();
  const items: PostItem[] = [];
  let held = big(reservation.heldPaise);
  let released = big(reservation.releasedPaise);
  let settledLines = big(reservation.settledLinePaise);
  let returned = big(reservation.returnedPaise);
  let pending = big(reservation.pendingReconciliationPaise);
  let open = reservation.openLineCount;
  let closed = 0;
  const now = deps.now();
  for (const c of closes) {
    // Re-read the recipient in this transaction: only open lines close, exactly once.
    const r = await deps.campaigns.CampaignRecipient.findOne(
      { _id: c.recipient._id, organizationId },
      null,
      { session },
    ).lean();
    if (!r) continue;
    const line = r.line;
    const late = c.kind === 'settle' && line.status === 'released';
    if (line.status !== 'held' && line.status !== 'pending_reconciliation' && !late) continue;
    const amount = late ? 0n : big(line.amountPaise);
    const set: Record<string, unknown> = { 'line.closedAt': now };
    if (c.kind === 'release') {
      if (amount > 0n) {
        items.push({
          op: { type: 'RELEASE', amount },
          idempotencyKey: `release:${r._id.toString()}:${line.generation}`,
          ref: { kind: 'campaign', id: reservation.ref.id, label: 'Released' },
        });
      }
      set['line.status'] = 'released';
      released += amount;
    } else {
      let p = big(line.amountPaise);
      const category = c.providerCategory ?? line.category;
      if (category !== line.category || late) {
        const key = line.pricingVersionId.toString();
        if (!versions.has(key)) versions.set(key, await loadVersion(line.pricingVersionId));
        const v = versions.get(key);
        if (v) {
          try {
            p = priceFromVersion(v, category, line.market).pricePaise;
          } catch {
            p = big(line.amountPaise); // no rate for that category: charge the reserved amount
          }
        }
      }
      if (p > 0n || amount > 0n) {
        items.push({
          op: { type: 'SETTLE', price: p, line: amount },
          idempotencyKey: `settle:${c.messageId!}`,
          ref: {
            kind: 'campaign',
            id: reservation.ref.id,
            label: late ? 'Charged for a message (late)' : 'Charged for messages',
          },
        });
      }
      set['line.settledPaise'] = p;
      // 5i-B04: reports read the charged amount from the message.
      await deps.campaigns.Message.updateOne(
        { _id: new Types.ObjectId(c.messageId!), organizationId },
        { $set: { 'billing.chargedPaise': p } },
        { session },
      );
      if (!late) {
        set['line.status'] = 'settled';
        settledLines += amount;
        if (amount > p) returned += amount - p;
      }
    }
    if (!late) {
      held -= amount;
      if (line.status === 'pending_reconciliation') pending -= amount;
      open -= 1;
    }
    const res = await deps.campaigns.CampaignRecipient.updateOne(
      { _id: r._id, organizationId, version: r.version },
      { $set: { ...set, version: r.version + 1 } },
      { session },
    );
    if (res.modifiedCount !== 1) throw new AppError('CONFLICT', 'Recipient changed concurrently');
    // D-078: funds the customer was told about (or that were under investigation) have moved.
    if (!late && (line.escalatedAt || line.heldNoticeAt)) {
      await queueFundsNotice(
        deps.billing.outbox,
        session,
        {
          organizationId,
          event: c.kind === 'release' ? 'funds_released' : 'funds_charged',
          subjectKey: `campaign:${reservation.ref.id}`,
          subject: 'campaign messages',
        },
        now,
      );
    }
    if (line.escalatedAt && !late && !c.adminDecision) {
      await resolveEscalationInTxn(
        deps.billing,
        session,
        r._id,
        c.kind === 'release' ? 'released' : 'settled',
      );
    }
    closed++;
  }
  if (items.length) {
    const wallet = await loadWallet(deps.billing, organizationId, session);
    await postItemsInTxn(deps.billing, session, wallet, items, ctx);
  }
  if (closed) {
    const res = await deps.billing.billing.Reservation.updateOne(
      { _id: reservation._id, organizationId, version: reservation.version },
      {
        $set: {
          heldPaise: held,
          releasedPaise: released,
          settledLinePaise: settledLines,
          returnedPaise: returned,
          pendingReconciliationPaise: pending,
          openLineCount: open,
          status: open === 0 ? 'closed' : 'active',
          version: reservation.version + 1,
        },
      },
      { session },
    );
    if (res.modifiedCount !== 1) throw new AppError('CONFLICT', 'Reservation changed concurrently');
  }
  return closed;
}

/** Unknown outcome: the line stays held for the reconciliation window (BILL-016, D-027). */
export async function markPendingReconciliationInTxn(
  deps: CampaignDeps,
  session: ClientSession,
  organizationId: Types.ObjectId,
  reservationId: Types.ObjectId,
  recipient: CampaignRecipientDoc,
  deadlineAt: Date,
) {
  // 5f-B12: amounts from the line as it is now, inside this transaction.
  const fresh = await deps.campaigns.CampaignRecipient.findOne(
    { _id: recipient._id, organizationId, 'line.status': 'held' },
    null,
    { session },
  ).lean();
  if (!fresh) return;
  const res = await deps.campaigns.CampaignRecipient.updateOne(
    { _id: fresh._id, organizationId, version: fresh.version, 'line.status': 'held' },
    {
      $set: {
        'line.status': 'pending_reconciliation',
        'line.deadlineAt': deadlineAt,
        'line.uncertainSince': deps.now(),
      },
      $inc: { version: 1 },
    },
    { session },
  );
  if (res.modifiedCount !== 1) throw new AppError('CONFLICT', 'Recipient changed concurrently');
  const r = await deps.billing.billing.Reservation.findOne(
    { _id: reservationId, organizationId },
    null,
    { session },
  ).lean();
  if (!r) throw new AppError('INTERNAL', 'Campaign reservation missing');
  const moved = await deps.billing.billing.Reservation.updateOne(
    { _id: r._id, organizationId, version: r.version },
    {
      $set: {
        pendingReconciliationPaise: big(r.pendingReconciliationPaise) + big(fresh.line.amountPaise),
        version: r.version + 1,
      },
    },
    { session },
  );
  if (moved.modifiedCount !== 1) throw new AppError('CONFLICT', 'Reservation changed concurrently');
}

/**
 * Reconciliation helper for campaign reservations: Σ open line amounts must equal the
 * reservation's heldPaise and the open line count its openLineCount (I5, 5f-B13).
 */
export async function campaignLineViolations(
  deps: CampaignDeps,
  organizationId: Types.ObjectId,
  campaignId: Types.ObjectId,
): Promise<string[]> {
  const c = await deps.campaigns.Campaign.findOne({ _id: campaignId, organizationId }).lean();
  if (!c?.reservationId || !c.committedAttemptId) return [];
  const r = await deps.billing.billing.Reservation.findOne({
    _id: c.reservationId,
    organizationId,
  }).lean();
  if (!r) return ['reservation missing'];
  const agg = await deps.campaigns.CampaignRecipient.aggregate<{ held: unknown; n: number }>([
    {
      $match: {
        organizationId,
        campaignId,
        launchAttemptId: c.committedAttemptId,
        'line.status': { $in: ['held', 'pending_reconciliation'] },
      },
    },
    { $group: { _id: null, held: { $sum: '$line.amountPaise' }, n: { $sum: 1 } } },
  ]);
  const out: string[] = [];
  if ((agg[0] ? big(agg[0].held) : 0n) !== big(r.heldPaise)) out.push('held amount');
  if ((agg[0]?.n ?? 0) !== r.openLineCount) out.push('open lines');
  if (big(r.totalPaise) !== big(r.heldPaise) + big(r.settledLinePaise) + big(r.releasedPaise))
    out.push('I5 total');
  return out;
}

import { trusted } from '@spectra/database';
import { Types } from 'mongoose';
import { decide } from '../authz/matrix';
import { assertCan } from '../authz/policy';
import { queueFundsNotice } from '../billing/funds-notices';
import { balancesOf, big, ensureWallet, monitoringOf, moneyTxn } from '../billing/wallet';
import type { CampaignDeps } from '../campaigns/deps';
import {
  currentContext,
  runWithContext,
  systemTenantContext,
  type RequestContext,
} from '../context';

/**
 * Funds held for reconciliation (D-078): amounts that are held because an outcome is uncertain or
 * a refund is not finishing, never ordinary reservations. Every query is scoped to one
 * organization; no provider IDs or provider responses are returned.
 */

export type HeldStatus =
  'waiting_for_confirmation' | 'under_investigation' | 'refund_in_progress' | 'refund_under_review';

export const HELD_STATUS_LABELS: Record<HeldStatus, string> = {
  waiting_for_confirmation: 'Waiting for delivery confirmation',
  under_investigation: 'Under investigation',
  refund_in_progress: 'Refund taking longer than usual',
  refund_under_review: 'Refund under review',
};

export interface HeldItem {
  kind: 'campaign' | 'message' | 'refund';
  /** Campaign, or the organization's own refund ID. */
  id: string | null;
  label: string;
  amountPaise: string;
  count: number;
  since: string;
  status: HeldStatus;
}

/** Replaces the items of one kind by a single unlabelled total (no names, IDs or counts of records). */
function mergeItems(items: HeldItem[], kind: HeldItem['kind'], label: string) {
  const mine = items.filter((i) => i.kind === kind);
  if (mine.length <= 0) return;
  const rest = items.filter((i) => i.kind !== kind);
  const worst = mine.some(
    (i) => i.status === 'under_investigation' || i.status === 'refund_under_review',
  )
    ? mine.find((i) => i.status === 'under_investigation' || i.status === 'refund_under_review')!
        .status
    : mine[0]!.status;
  rest.push({
    kind,
    id: null,
    label,
    amountPaise: mine.reduce((t, i) => t + BigInt(i.amountPaise), 0n).toString(),
    count: mine.reduce((t, i) => t + i.count, 0),
    since: mine.map((i) => i.since).sort()[0]!,
    status: worst,
  });
  items.splice(0, items.length, ...rest);
}

export async function getHeldFunds(deps: CampaignDeps) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'wallet.view_balance');
  const org = tenant.organizationId;
  // Totals are for everyone who may see the balance. Names, IDs and individual refunds follow the
  // permissions of the data they come from; other roles get unlabelled totals per kind.
  const mayNameCampaigns = decide(tenant.role, 'campaigns.view').kind === 'allow';
  const mayListRefunds = decide(tenant.role, 'wallet.view_ledger').kind === 'allow';
  const billing = deps.billing;
  await ensureWallet(billing, org);
  const wallet = (await billing.billing.Wallet.findOne({ organizationId: org }).lean())!;
  const b = balancesOf(wallet);
  const items: HeldItem[] = [];
  const now = billing.now();

  const lines = await deps.campaigns.CampaignRecipient.aggregate<{
    _id: { campaignId: Types.ObjectId; escalated: boolean };
    amount: unknown;
    n: number;
    since: Date | null;
  }>([
    { $match: { organizationId: org, 'line.status': 'pending_reconciliation' } },
    {
      $group: {
        _id: {
          campaignId: '$campaignId',
          escalated: { $gt: ['$line.escalatedAt', null] },
        },
        amount: { $sum: '$line.amountPaise' },
        n: { $sum: 1 },
        since: { $min: { $ifNull: ['$line.uncertainSince', '$createdAt'] } },
      },
    },
  ]);
  const names = new Map(
    (
      await deps.campaigns.Campaign.find(
        { organizationId: org, _id: trusted({ $in: lines.map((l) => l._id.campaignId) }) },
        { name: 1 },
      ).lean()
    ).map((c) => [c._id.toString(), c.name]),
  );
  for (const l of lines) {
    const id = l._id.campaignId.toString();
    items.push({
      kind: 'campaign',
      id,
      label: `Campaign "${names.get(id) ?? 'Untitled'}"`,
      amountPaise: big(l.amount).toString(),
      count: l.n,
      since: (l.since ?? now).toISOString(),
      status: l._id.escalated ? 'under_investigation' : 'waiting_for_confirmation',
    });
  }

  const singles = await billing.billing.Reservation.find({
    organizationId: org,
    status: 'active',
    kind: 'single',
    'line.status': 'pending_reconciliation',
  })
    .sort({ createdAt: 1 })
    .limit(200)
    .lean();
  for (const escalated of [true, false]) {
    const group = singles.filter((r) => !!r.line?.escalatedAt === escalated);
    if (!group.length) continue;
    items.push({
      kind: 'message',
      id: null,
      label: group.length === 1 ? 'One message' : `${group.length} individual messages`,
      amountPaise: group.reduce((t, r) => t + big(r.line!.amountPaise), 0n).toString(),
      count: group.length,
      since: (group[0]!.line!.uncertainSince ?? group[0]!.createdAt).toISOString(),
      status: escalated ? 'under_investigation' : 'waiting_for_confirmation',
    });
  }

  const slow = now.getTime() - monitoringOf(billing.config).heldFundsNoticeMs;
  const refunds = await billing.billing.Refund.find({
    organizationId: org,
    status: trusted({ $in: ['approved', 'submitted'] }) as unknown as 'approved',
  })
    .limit(100)
    .lean();
  for (const r of refunds) {
    const since = r.approvedAt ?? r.createdAt;
    if (!r.needsReview && since.getTime() > slow) continue;
    items.push({
      kind: 'refund',
      id: r._id.toString(),
      label: 'Refund to your payment method',
      amountPaise: big(r.walletAmountPaise).toString(),
      count: 1,
      since: since.toISOString(),
      status: r.needsReview ? 'refund_under_review' : 'refund_in_progress',
    });
  }

  if (!mayNameCampaigns) mergeItems(items, 'campaign', 'Campaign messages');
  if (!mayListRefunds) mergeItems(items, 'refund', 'Refund to your payment method');

  return {
    availablePaise: b.available.toString(),
    reservedPaise: b.reserved.toString(),
    holdsPaise: (b.refundPending + b.dispute).toString(),
    /** Everything in the wallet that is yours: available, reserved and on hold. */
    totalPaise: (b.available + b.reserved + b.refundPending + b.dispute).toString(),
    heldForReconciliationPaise: items.reduce((t, i) => t + BigInt(i.amountPaise), 0n).toString(),
    items,
  };
}

/**
 * Tells organizations about funds held longer than the normal processing period. Each held item
 * is marked once, so it is announced once; one notice covers a campaign or all single messages.
 */
export async function notifyLongHeldFunds(deps: CampaignDeps, limit = 500): Promise<number> {
  const billing = deps.billing;
  const now = billing.now();
  const cutoff = new Date(now.getTime() - monitoringOf(billing.config).heldFundsNoticeMs);
  const correlationId = `held-funds:${now.getTime()}`;
  const sys: RequestContext = { actor: { kind: 'system', job: 'reconciliation' }, correlationId };
  const held = {
    'line.status': 'pending_reconciliation',
    'line.uncertainSince': trusted({ $lte: cutoff }),
    'line.heldNoticeAt': trusted({ $exists: false }),
  };
  let notices = 0;

  const recipients = await runWithContext(sys, () =>
    deps.campaigns.CampaignRecipient.find(held as never, { organizationId: 1, campaignId: 1 })
      .setOptions({ crossTenant: 'long-held campaign lines' })
      .limit(limit)
      .lean(),
  );
  const groups = new Map<string, typeof recipients>();
  for (const r of recipients) {
    const key = `${r.organizationId.toString()}:${r.campaignId.toString()}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  for (const rows of groups.values()) {
    const { organizationId, campaignId } = rows[0]!;
    await runWithContext(
      systemTenantContext('billing-deadlines', organizationId, correlationId),
      () =>
        moneyTxn(billing, async (session) => {
          await deps.campaigns.CampaignRecipient.updateMany(
            { organizationId, _id: trusted({ $in: rows.map((r) => r._id) }) },
            { $set: { 'line.heldNoticeAt': now } },
            { session },
          );
          await queueFundsNotice(
            billing.outbox,
            session,
            {
              organizationId,
              event: 'funds_held_long',
              subjectKey: `campaign:${campaignId.toString()}`,
              subject: 'campaign messages',
            },
            now,
          );
        }),
    );
    notices++;
  }

  const singles = await runWithContext(sys, () =>
    billing.billing.Reservation.find({ ...held, kind: 'single' } as never, { organizationId: 1 })
      .setOptions({ crossTenant: 'long-held single lines' })
      .limit(limit)
      .lean(),
  );
  const refunds = await runWithContext(sys, () =>
    billing.billing.Refund.find({
      status: trusted({ $in: ['approved', 'submitted'] }) as unknown as 'approved',
      approvedAt: trusted({ $lte: cutoff }) as unknown as Date,
      heldNoticeAt: trusted({ $exists: false }) as unknown as Date,
    })
      .setOptions({ crossTenant: 'long-held refunds' })
      .limit(limit)
      .lean(),
  );
  const byOrg = new Map<string, Types.ObjectId[]>();
  for (const r of singles) {
    const key = r.organizationId.toString();
    byOrg.set(key, [...(byOrg.get(key) ?? []), r._id]);
  }
  for (const [org, ids] of byOrg) {
    const organizationId = new Types.ObjectId(org);
    await runWithContext(
      systemTenantContext('billing-deadlines', organizationId, correlationId),
      () =>
        moneyTxn(billing, async (session) => {
          await billing.billing.Reservation.updateMany(
            { organizationId, _id: trusted({ $in: ids }) },
            { $set: { 'line.heldNoticeAt': now } },
            { session },
          );
          await queueFundsNotice(
            billing.outbox,
            session,
            {
              organizationId,
              event: 'funds_held_long',
              subjectKey: 'messages',
              subject: 'messages',
            },
            now,
          );
        }),
    );
    notices++;
  }
  for (const r of refunds) {
    const organizationId = r.organizationId;
    await runWithContext(
      systemTenantContext('billing-deadlines', organizationId, correlationId),
      () =>
        moneyTxn(billing, async (session) => {
          const marked = await billing.billing.Refund.updateOne(
            { _id: r._id, organizationId, heldNoticeAt: trusted({ $exists: false }) },
            { $set: { heldNoticeAt: now } },
            { session, timestamps: false },
          );
          if (marked.modifiedCount !== 1) return;
          await queueFundsNotice(
            billing.outbox,
            session,
            {
              organizationId,
              event: 'funds_held_long',
              subjectKey: `refund:${r._id.toString()}`,
              subject: 'a refund',
            },
            now,
          );
        }),
    );
    notices++;
  }
  return notices;
}

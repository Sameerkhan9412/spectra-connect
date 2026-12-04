import { trusted } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import { Types } from 'mongoose';
import { currentContext, runWithContext, systemTenantContext } from '../context';
import type { OutboxModel } from '../jobs/outbox';
import { queueNotice } from '../notifications/service';
import type { PriceChangeNoticeDoc, PricingVersionDoc } from './models';
import { priceFromVersion, resolvePricingVersion } from './pricing';
import { findLiveSubscription } from './subscriptions';
import type { BillingDeps } from './wallet';

/**
 * D-066 price change notices. When a verified version changes what an organization pays, its
 * owners and billing administrators get an in-app notice, an email and a dashboard announcement
 * with current and revised prices, the effective time, the categories and the reason. Nothing is
 * billed retroactively: prices are resolved at reservation time and stored on each line.
 */

/** Default advance notice (configurable, PRICE_CHANGE_NOTICE_DAYS). */
export const DEFAULT_PRICE_CHANGE_NOTICE_MS = 7 * 24 * 3600_000;
const BATCH = 200;

function priceOrNull(v: PricingVersionDoc | null, category: string, market: string) {
  if (!v) return null;
  try {
    return priceFromVersion(v, category, market).pricePaise;
  } catch {
    return null; // no rate for this category and market in the current version
  }
}

/**
 * Worker job `pricing.notice`: finds the organizations whose prices change with this version
 * (scope org > plan > global, the same resolution billing uses) and records one notice each.
 * Idempotent: one notice per organization and version (unique index), notices deduplicated.
 */
export async function dispatchPriceChangeNotices(
  deps: BillingDeps & { outbox: OutboxModel },
  versionId: string,
  correlationId: string,
): Promise<{ notified: number }> {
  if (!Types.ObjectId.isValid(versionId)) return { notified: 0 };
  const v = await deps.billing.PricingVersion.findById(versionId).lean();
  if (!v || v.status !== 'verified') return { notified: 0 };
  const before = new Date(v.effectiveFrom.getTime() - 1);
  // 6a1-B05: a back-dated version already superseded by a later one changes nothing now.
  const checkAt = new Date(Math.max(deps.now().getTime(), v.effectiveFrom.getTime()));
  let notified = 0;
  let failed = 0;
  let lastId: Types.ObjectId | null = null;
  for (;;) {
    const orgs: { _id: Types.ObjectId }[] = await deps.core.Organization.find(
      {
        status: 'active',
        ...(v.scope.kind === 'org'
          ? { _id: new Types.ObjectId(v.scope.refId) }
          : lastId
            ? { _id: trusted({ $gt: lastId }) }
            : {}),
      } as never,
      { _id: 1 },
    )
      .sort({ _id: 1 })
      .limit(BATCH)
      .lean();
    if (orgs.length === 0 || (v.scope.kind === 'org' && lastId)) break;
    lastId = orgs[orgs.length - 1]!._id;
    for (const { _id: org } of orgs) {
      const ctx = systemTenantContext('pricing-notice', org, correlationId);
      // 6a1-B02: one organization's failure does not stop the others; the job retries.
      const done = await runWithContext(ctx, async () => {
        const sub = await findLiveSubscription(deps, org);
        const args = { organizationId: org, ...(sub ? { planCode: sub.planCode } : {}) };
        const next = await resolvePricingVersion(deps, { ...args, at: checkAt });
        if (!next?._id.equals(v._id)) return false; // a more specific scope or later version
        const current = await resolvePricingVersion(deps, { ...args, at: before });
        // 6a1-B01: every category and market in either version, so OTHER-market fallbacks
        // and removed rates are reported too.
        const keys = new Map<string, { category: string; market: string }>();
        for (const r of [...(current?.rates ?? []), ...v.rates]) {
          keys.set(`${r.category}:${r.market}`, { category: r.category, market: r.market });
        }
        const rows: PriceChangeNoticeDoc['rows'] = [];
        for (const { category, market } of keys.values()) {
          const now = priceOrNull(current, category, market);
          const then = priceOrNull(v, category, market);
          if (now === then) continue;
          rows.push({
            category,
            market,
            ...(now !== null ? { currentPaise: now.toString() } : {}),
            ...(then !== null ? { newPaise: then.toString() } : {}),
          });
        }
        if (rows.length === 0) return false;
        // One notice per organization and version (unique index); a retry finds it present.
        let created = true;
        try {
          await deps.billing.PriceChangeNotice.create([
            {
              organizationId: org,
              pricingVersionId: v._id,
              effectiveFrom: v.effectiveFrom,
              rows: rows.slice(0, 50),
              reason: v.changeReason ?? 'Not recorded',
              urgent: !!v.urgentReason,
            },
          ]);
        } catch (err) {
          if ((err as { code?: number }).code !== 11000) throw err;
          created = false;
        }
        await queueNotice(
          deps.outbox,
          null,
          {
            organizationId: org,
            kind: 'price_change',
            data: {
              effectiveFrom: v.effectiveFrom.toISOString(),
              reason: v.changeReason ?? '',
              urgent: v.urgentReason ? 'yes' : '',
              rows: rows
                .slice(0, 20)
                .map(
                  (r) => `${r.category}:${r.market}:${r.currentPaise ?? '-'}:${r.newPaise ?? '-'}`,
                )
                .join(';'),
            },
            dedupKey: `price-change:${v._id.toString()}:${org.toString()}`,
          },
          deps.now(),
        );
        return created;
      }).catch((err: unknown) => {
        failed++;
        deps.log?.error(
          { versionId, organizationId: org.toString(), err: (err as Error).name },
          'price change notice failed',
        );
        return false;
      });
      if (done) notified++;
    }
  }
  deps.log?.info({ versionId, notified, failed }, 'price change notices dispatched');
  // Retried by the outbox (idempotent per organization); dead letters are alerted (R-list).
  if (failed > 0) throw new Error(`price change notices failed for ${failed} organizations`);
  return { notified };
}

/** Dashboard announcement: price changes for this organization effective soon or recently. */
export async function upcomingPriceChanges(deps: BillingDeps) {
  const ctx = currentContext();
  const org = ctx?.tenant?.organizationId;
  if (!org) throw new AppError('UNAUTHENTICATED', 'Sign in required');
  const since = new Date(deps.now().getTime() - 24 * 3600_000);
  const rows = await deps.billing.PriceChangeNotice.find({
    organizationId: org,
    effectiveFrom: trusted({ $gte: since }),
  } as never)
    .sort({ effectiveFrom: 1 })
    .limit(5)
    .lean();
  return rows.map((n) => ({
    id: n._id.toString(),
    effectiveFrom: n.effectiveFrom.toISOString(),
    reason: n.reason,
    urgent: n.urgent,
    rows: n.rows,
  }));
}

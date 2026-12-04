import {
  isBelowCost,
  providerCostMicroPaise,
  tenantPricePaise,
  type Markup,
} from '@spectra/billing-math';
import { trusted } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import { Types } from 'mongoose';
import { z } from 'zod';
import { currentContext, type RequestContext } from '../context';
import { enqueue } from '../jobs/outbox';
import { assertPlatformAdmin, platformAudit } from './admin';
import type { PricingVersionDoc } from './models';
import { big, moneyTxn, type BillingDeps } from './wallet';

/**
 * Versioned pricing (BILL-022/023/025, BILLING_DESIGN §3, D-006). No provider price is defined in
 * code: platform admins enter rates from the official rate card with source URL and retrieval
 * date; a version is immutable once verified. Resolution at time t for org o on plan p: the
 * verified version with the latest effectiveFrom ≤ t in scope org:o, else plan:p, else global.
 * Synthetic versions (dev/test fixtures) are usable only when BILLING_ALLOW_SYNTHETIC_PRICING is
 * on, which config refuses in production.
 */

export const MESSAGE_CATEGORIES = ['marketing', 'utility', 'authentication', 'service'] as const;
export type MessageCategory = (typeof MESSAGE_CATEGORIES)[number];

/** Hosts accepted as an official pricing source for non-synthetic versions [VERIFY]. */
const OFFICIAL_SOURCE_HOSTS = new Set(['developers.facebook.com', 'business.whatsapp.com']);

const decimal = z.string().regex(/^\d{1,15}(\.\d{1,12})?$/);
const rateInput = z.strictObject({
  category: z.enum(MESSAGE_CATEGORIES),
  market: z.string().regex(/^[A-Z]{2}$|^OTHER$/),
  sourceCurrency: z.string().regex(/^[A-Z]{3}$/),
  sourceAmount: decimal,
  fxRate: decimal,
  fxSource: z.string().max(200).optional(),
  fxDate: z.coerce.date().optional(),
});
const versionInput = z
  .strictObject({
    scope: z.strictObject({
      kind: z.enum(['global', 'plan', 'org']),
      refId: z.string().max(64).optional(),
    }),
    effectiveFrom: z.coerce.date(),
    rates: z.array(rateInput).min(1).max(500),
    markup: z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('fixed'), paise: z.string().regex(/^\d{1,9}$/) }),
      z.strictObject({ type: z.literal('bps'), bps: z.number().int().min(0).max(1_000_000) }),
    ]),
    // 5e-S08: https only (rendered as a link in the admin console).
    sourceUrl: z
      .url({ protocol: /^https$/ })
      .max(500)
      .optional(),
    retrievedAt: z.coerce.date().optional(),
    synthetic: z.boolean().default(false),
  })
  .superRefine((v, ctx) => {
    if (v.scope.kind !== 'global' && !v.scope.refId)
      ctx.addIssue({ code: 'custom', path: ['scope', 'refId'], message: 'required' });
    if (v.scope.kind === 'org' && v.scope.refId && !Types.ObjectId.isValid(v.scope.refId))
      ctx.addIssue({ code: 'custom', path: ['scope', 'refId'], message: 'invalid organization' });
    const seen = new Set<string>();
    for (const r of v.rates) {
      const k = `${r.category}:${r.market}`;
      if (seen.has(k)) ctx.addIssue({ code: 'custom', path: ['rates'], message: `duplicate ${k}` });
      seen.add(k);
      if (r.sourceCurrency === 'INR' && r.fxRate !== '1' && !/^1\.0+$/.test(r.fxRate))
        ctx.addIssue({ code: 'custom', path: ['rates'], message: 'INR rates need fxRate 1' });
    }
    if (!v.synthetic && v.sourceUrl && !OFFICIAL_SOURCE_HOSTS.has(new URL(v.sourceUrl).hostname))
      ctx.addIssue({
        code: 'custom',
        path: ['sourceUrl'],
        message: 'not an official pricing source',
      });
    if (!v.synthetic && (!v.sourceUrl || !v.retrievedAt))
      ctx.addIssue({
        code: 'custom',
        path: ['sourceUrl'],
        message: 'source URL and retrieval date are required',
      });
  });

export function markupOf(v: Pick<PricingVersionDoc, 'markup'>): Markup {
  return v.markup.type === 'fixed'
    ? { type: 'fixed', paise: big(v.markup.paise) }
    : { type: 'bps', bps: v.markup.bps ?? 0 };
}

/** Tenant price per category × market for a version (preview and estimates). */
export function priceTable(v: Pick<PricingVersionDoc, 'rates' | 'markup'>) {
  const markup = markupOf(v);
  return v.rates.map((r) => {
    const cost = big(r.providerCostMicroPaise);
    const price = tenantPricePaise(cost, markup);
    return {
      category: r.category,
      market: r.market,
      providerCostMicroPaise: cost,
      pricePaise: price,
      belowCost: isBelowCost(price, cost),
    };
  });
}

/** BILL-022: platform admin creates a draft version. */
export async function createPricingVersion(deps: BillingDeps, input: unknown) {
  const ctx = currentContext();
  const admin = assertPlatformAdmin(ctx);
  const parsed = versionInput.safeParse(input);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', 'Invalid pricing version', {
      fields: parsed.error.issues.map((i) => i.path.join('.')),
    });
  }
  const v = parsed.data;
  if (v.synthetic && deps.config.production) {
    throw new AppError('FORBIDDEN', 'Synthetic pricing is not allowed in production');
  }
  // 5e-S07: the version and its platform audit row commit together.
  return moneyTxn(deps, async (session) => {
    const [doc] = await deps.billing.PricingVersion.create(
      [
        {
          scope: v.scope.kind === 'global' ? { kind: 'global' } : v.scope,
          status: 'draft',
          effectiveFrom: v.effectiveFrom,
          rates: v.rates.map((r) => ({
            ...r,
            providerCostMicroPaise: providerCostMicroPaise(r.sourceAmount, r.fxRate),
          })),
          markup:
            v.markup.type === 'fixed'
              ? { type: 'fixed', paise: BigInt(v.markup.paise) }
              : { type: 'bps', bps: v.markup.bps },
          ...(v.sourceUrl ? { sourceUrl: v.sourceUrl } : {}),
          ...(v.retrievedAt ? { retrievedAt: v.retrievedAt } : {}),
          synthetic: v.synthetic,
          createdBy: admin.userId,
        },
      ] as Partial<PricingVersionDoc>[],
      { session },
    );
    await platformAudit(
      deps,
      ctx!,
      {
        action: 'pricing.version_created',
        target: { kind: 'pricing_version', id: doc!._id.toString() },
        diff: { scope: v.scope.kind, synthetic: v.synthetic, rates: v.rates.length },
      },
      session,
    );
    return { id: doc!._id.toString() };
  });
}

/**
 * BILL-022/025: verify & activate (re-auth). Production refuses synthetic versions and versions
 * without an official source. Below-cost rows need a reason (audited).
 */
export async function verifyPricingVersion(
  deps: BillingDeps,
  args: { id: string; belowCostReason?: string; changeReason?: string; urgentReason?: string },
) {
  const ctx = currentContext();
  const admin = assertPlatformAdmin(ctx, { reauth: true, now: deps.now() });
  if (!Types.ObjectId.isValid(args.id))
    throw new AppError('NOT_FOUND', 'Pricing version not found');
  const v = await deps.billing.PricingVersion.findById(args.id).lean();
  if (!v || v.status !== 'draft')
    throw new AppError('NOT_FOUND', 'Draft pricing version not found');
  if (v.synthetic && (deps.config.production || !deps.config.allowSyntheticPricing)) {
    throw new AppError('FORBIDDEN', 'Synthetic pricing cannot be activated here');
  }
  if (!v.synthetic) {
    const host = v.sourceUrl ? new URL(v.sourceUrl).hostname : '';
    if (!OFFICIAL_SOURCE_HOSTS.has(host) || !v.retrievedAt) {
      throw new AppError(
        'CONFLICT',
        'An official source URL and retrieval date are required (PG-3)',
      );
    }
  }
  // D-066: a version that replaces live pricing needs a customer-facing reason and the notice
  // period, unless an urgent provider-imposed exception is recorded by a second administrator.
  const liveFilter = {
    _id: trusted({ $ne: v._id }),
    status: 'verified',
    ...(deps.config.allowSyntheticPricing && !deps.config.production ? {} : { synthetic: false }),
  } as never;
  const replacesLive = await deps.billing.PricingVersion.exists(liveFilter);
  const changeReason = args.changeReason?.trim().slice(0, 500) ?? '';
  const urgentReason = args.urgentReason?.trim().slice(0, 500) ?? '';
  const noticeMs = deps.config.priceChangeNoticeMs ?? 7 * 24 * 3600_000;
  const earliest = new Date(deps.now().getTime() + noticeMs);
  const urgent = !!replacesLive && v.effectiveFrom.getTime() < earliest.getTime();
  if (replacesLive) {
    if (changeReason.length < 10) {
      throw new AppError(
        'VALIDATION_FAILED',
        'Give the reason for the price change (at least 10 characters); customers see it',
        { fields: ['changeReason'] },
      );
    }
    if (urgent && urgentReason.length < 10) {
      throw new AppError(
        'CONFLICT',
        `Customers need ${Math.round(noticeMs / 86_400_000)} days' notice: create a draft effective on or after ${earliest.toISOString()} (UTC), or record an urgent provider-imposed exception`,
        { reason: 'notice_period', earliest: earliest.toISOString() },
      );
    }
    if (urgent && v.createdBy === admin.userId) {
      throw new AppError(
        'FORBIDDEN',
        'An urgent price change needs a second administrator: the person who created the draft cannot verify it',
      );
    }
  }
  const below = priceTable(v).filter((r) => r.belowCost);
  if (below.length > 0 && !args.belowCostReason?.trim()) {
    throw new AppError('CONFLICT', 'Some prices are below cost; a reason is required', {
      rows: below.map((r) => `${r.category}:${r.market}`),
    });
  }
  return moneyTxn(deps, async (session) => {
    const res = await deps.billing.PricingVersion.updateOne(
      { _id: v._id, status: 'draft' },
      {
        $set: {
          status: 'verified',
          verifiedBy: admin.userId,
          verifiedAt: deps.now(),
          ...(changeReason ? { changeReason } : {}),
          ...(urgent ? { urgentReason } : {}),
          ...(below.length > 0
            ? {
                belowCostApproved: {
                  by: admin.userId,
                  reason: args.belowCostReason!.trim().slice(0, 500),
                },
              }
            : {}),
        },
      },
      { session },
    );
    if (res.modifiedCount !== 1) throw new AppError('CONFLICT', 'Pricing version changed; reload');
    // 6a1-B03: another version verified meanwhile turns this into a change needing notice.
    if (!replacesLive && (await deps.billing.PricingVersion.exists(liveFilter).session(session))) {
      throw new AppError('CONFLICT', 'Another pricing version was verified meanwhile; reload');
    }
    await platformAudit(
      deps,
      ctx!,
      {
        action: 'pricing.version_verified',
        target: { kind: 'pricing_version', id: v._id.toString() },
        // 6a-B05: a start date already passed takes effect at verification; the audit says so.
        diff: {
          belowCostRows: below.length,
          effectiveFrom: v.effectiveFrom.toISOString(),
          ...(v.effectiveFrom.getTime() < deps.now().getTime()
            ? { effectiveFromPassed: true, activeFrom: deps.now().toISOString() }
            : {}),
          ...(replacesLive ? { notice: urgent ? 'urgent_exception' : 'standard' } : {}),
        },
        // 6a1-B06: both reasons when a change is urgent and below cost.
        ...(urgent || below.length > 0
          ? {
              reason: [
                urgent ? `Urgent: ${urgentReason}` : '',
                below.length > 0 ? `Below cost: ${args.belowCostReason!.trim()}` : '',
              ]
                .filter(Boolean)
                .join(' | ')
                .slice(0, 1000),
            }
          : {}),
      },
      session,
    );
    if (replacesLive) {
      await enqueue(
        deps.outbox,
        session,
        {
          type: 'pricing.notice',
          dedupKey: `pricing-notice:${v._id.toString()}`,
          payload: { pricingVersionId: v._id.toString() },
        },
        deps.now(),
      );
    }
    return { verified: true, urgent, noticeFrom: replacesLive ? deps.now().toISOString() : null };
  });
}

/** BILL-022 resolution (org > plan > global), verified only, effectiveFrom ≤ at. */
export async function resolvePricingVersion(
  deps: BillingDeps,
  args: { organizationId: Types.ObjectId; planCode?: string; at: Date },
): Promise<PricingVersionDoc | null> {
  const scopes: { kind: 'org' | 'plan' | 'global'; refId?: string }[] = [
    { kind: 'org', refId: args.organizationId.toString() },
    ...(args.planCode ? [{ kind: 'plan' as const, refId: args.planCode }] : []),
    { kind: 'global' },
  ];
  for (const scope of scopes) {
    const found = await deps.billing.PricingVersion.findOne({
      'scope.kind': scope.kind,
      ...(scope.refId
        ? { 'scope.refId': scope.refId }
        : { 'scope.refId': trusted({ $exists: false }) }),
      status: 'verified',
      effectiveFrom: trusted({ $lte: args.at }) as unknown as Date,
      ...(deps.config.allowSyntheticPricing && !deps.config.production ? {} : { synthetic: false }),
    })
      .sort({ effectiveFrom: -1 })
      .lean();
    if (found) return found;
  }
  return null;
}

export interface ResolvedPrice {
  pricingVersionId: Types.ObjectId;
  pricePaise: bigint;
  unitPriceMicroPaise: bigint;
  synthetic: boolean;
}

/** Price for one message of `category` to `market` from a given version. */
export function priceFromVersion(
  v: PricingVersionDoc,
  category: string,
  market: string,
): ResolvedPrice {
  const rate =
    v.rates.find((r) => r.category === category && r.market === market) ??
    v.rates.find((r) => r.category === category && r.market === 'OTHER');
  if (!rate) {
    throw new AppError('CONFLICT', 'No price is configured for this message type and country', {
      reason: 'no_price',
      category,
      market,
    });
  }
  const cost = big(rate.providerCostMicroPaise);
  const markup = markupOf(v);
  const pricePaise = tenantPricePaise(cost, markup);
  return {
    pricingVersionId: v._id,
    pricePaise,
    unitPriceMicroPaise:
      markup.type === 'fixed'
        ? cost + markup.paise * 10_000n
        : (cost * (10_000n + BigInt(markup.bps))) / 10_000n,
    synthetic: v.synthetic,
  };
}

export async function resolvePrice(
  deps: BillingDeps,
  args: {
    organizationId: Types.ObjectId;
    planCode?: string;
    category: string;
    market: string;
    at: Date;
  },
): Promise<ResolvedPrice> {
  const v = await resolvePricingVersion(deps, args);
  if (!v) {
    throw new AppError('CONFLICT', 'Message pricing is not configured yet', {
      reason: 'no_pricing',
    });
  }
  return priceFromVersion(v, args.category, args.market);
}

/**
 * Development fixture: a verified **synthetic** global version (clearly fake numbers, labelled
 * "Synthetic: dev/test only"). Never runs in production or without the synthetic-pricing flag.
 */
export async function seedSyntheticPricing(deps: BillingDeps, ctx: RequestContext) {
  if (deps.config.production || !deps.config.allowSyntheticPricing) return { seeded: false };
  const existing = await deps.billing.PricingVersion.findOne({
    'scope.kind': 'global',
    status: 'verified',
  }).lean();
  if (existing) return { seeded: false };
  const at = new Date(Date.UTC(2026, 0, 1));
  const rates = (
    [
      ['marketing', '1.00'],
      ['utility', '0.20'],
      ['authentication', '0.20'],
      ['service', '0.10'],
    ] as const
  ).flatMap(([category, amount]) =>
    ['IN', 'OTHER'].map((market) => ({
      category,
      market,
      sourceCurrency: 'INR',
      sourceAmount: amount,
      fxRate: '1',
      providerCostMicroPaise: providerCostMicroPaise(amount, '1'),
    })),
  );
  try {
    await deps.billing.PricingVersion.create([
      {
        scope: { kind: 'global' },
        status: 'verified',
        effectiveFrom: at,
        rates,
        markup: { type: 'bps', bps: 0 },
        synthetic: true,
        createdBy: ctx.actor.kind === 'system' ? `system:${ctx.actor.job}` : 'system',
        verifiedBy: 'system:dev-seed',
        verifiedAt: deps.now(),
      },
    ] as Partial<PricingVersionDoc>[]);
  } catch {
    return { seeded: false }; // another process seeded it first (unique index)
  }
  return { seeded: true };
}

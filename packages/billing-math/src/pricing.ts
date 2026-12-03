import { ceilDiv, MICRO_PER_PAISE } from './money';

/**
 * Price and tax arithmetic (BILLING_DESIGN §3.2, BILL-019/021/023, U-07). Integers only; the
 * tenant price is rounded up to the paise **once**. No provider price is defined here (D-006):
 * rates come from verified pricing versions.
 */

export type Markup = { type: 'fixed'; paise: bigint } | { type: 'bps'; bps: number };

const MICRO_PER_RUPEE = MICRO_PER_PAISE * 100n; // 1 rupee = 100 paise = 1,000,000 µp

/** Parses a non-negative decimal string exactly: "84.5025" → { units: 845025n, scale: 4 }. */
export function parseDecimal(value: string): { units: bigint; scale: number } {
  if (!/^\d{1,15}(\.\d{1,12})?$/.test(value)) {
    throw new RangeError(`not a non-negative decimal: "${value}"`);
  }
  const [int, frac = ''] = value.split('.');
  return { units: BigInt(`${int}${frac}`), scale: frac.length };
}

/** Rounds a non-negative rational half up. */
export function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n || numerator < 0n) throw new RangeError('non-negative rational required');
  return (2n * numerator + denominator) / (2n * denominator);
}

/**
 * Provider cost in micro-paise from a rate-card amount in the source currency's major unit and an
 * FX rate to INR (1 for INR). Computed once when a pricing version is created and stored with its
 * FX source and date, so sends never use floating point or live FX (BILLING_DESIGN §3.2).
 */
export function providerCostMicroPaise(sourceAmount: string, fxRate: string): bigint {
  const a = parseDecimal(sourceAmount);
  const f = parseDecimal(fxRate);
  const numerator = a.units * f.units * MICRO_PER_RUPEE;
  const denominator = 10n ** BigInt(a.scale + f.scale);
  return roundHalfUp(numerator, denominator);
}

/** Tenant price per message in paise: cost + markup, rounded up to the paise once (BILL-023). */
export function tenantPricePaise(costMicro: bigint, markup: Markup): bigint {
  if (costMicro < 0n) throw new RangeError('cost must be ≥ 0');
  if (markup.type === 'fixed') {
    if (markup.paise < 0n) throw new RangeError('markup must be ≥ 0');
    return ceilDiv(costMicro + markup.paise * MICRO_PER_PAISE, MICRO_PER_PAISE);
  }
  if (!Number.isInteger(markup.bps) || markup.bps < 0 || markup.bps > 1_000_000) {
    throw new RangeError('bps must be an integer within 0..1,000,000');
  }
  // priceMicro = c × (10,000 + b) / 10,000; price = ceil(priceMicro / 10,000).
  return ceilDiv(costMicro * (10_000n + BigInt(markup.bps)), 10_000n * MICRO_PER_PAISE);
}

/** Below cost when p × 10,000 < c (needs an approved, audited reason on the version). */
export function isBelowCost(pricePaise: bigint, costMicro: bigint): boolean {
  return pricePaise * MICRO_PER_PAISE < costMicro;
}

/** Tax on a recharge credit, rounded half up (BR-023; rate is configuration, NEEDS LEGAL REVIEW). */
export function taxOnCredit(creditPaise: bigint, rateBps: number): bigint {
  if (!Number.isInteger(rateBps) || rateBps < 0 || rateBps > 10_000) {
    throw new RangeError('tax rate must be an integer within 0..10,000 bps');
  }
  if (creditPaise < 0n) throw new RangeError('credit must be ≥ 0');
  return roundHalfUp(creditPaise * BigInt(rateBps), 10_000n);
}

/** BILL-019: tax refunded with a wallet refund R = floor(tax × R ÷ credit). NEEDS LEGAL REVIEW. */
export function refundTaxPortion(
  taxPaise: bigint,
  refundPaise: bigint,
  creditPaise: bigint,
): bigint {
  if (creditPaise <= 0n) throw new RangeError('credit must be positive');
  if (refundPaise < 0n || refundPaise > creditPaise) throw new RangeError('refund out of range');
  return (taxPaise * refundPaise) / creditPaise;
}

/**
 * BILL-019/021: the wallet (credit) portion of a provider amount x paid against an order of
 * `total` = credit + tax: ceil(x × credit ÷ total). NEEDS LEGAL REVIEW.
 */
export function creditPortion(xPaise: bigint, creditPaise: bigint, totalPaise: bigint): bigint {
  if (totalPaise <= 0n || creditPaise < 0n || creditPaise > totalPaise) {
    throw new RangeError('invalid order amounts');
  }
  if (xPaise < 0n || xPaise > totalPaise) throw new RangeError('amount out of range');
  return ceilDiv(xPaise * creditPaise, totalPaise);
}

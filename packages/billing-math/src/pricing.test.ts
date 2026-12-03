import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  creditPortion,
  isBelowCost,
  parseDecimal,
  providerCostMicroPaise,
  refundTaxPortion,
  roundHalfUp,
  taxOnCredit,
  tenantPricePaise,
} from './pricing';

/** Synthetic numbers only; no real provider price appears in tests (D-006). */
describe('decimal parsing and rounding', () => {
  it('parses exactly and rejects anything else', () => {
    expect(parseDecimal('84.5025')).toEqual({ units: 845025n, scale: 4 });
    expect(parseDecimal('7')).toEqual({ units: 7n, scale: 0 });
    for (const bad of ['-1', '1e3', '1.', '.5', '1,000', ' 1', 'NaN']) {
      expect(() => parseDecimal(bad)).toThrow(RangeError);
    }
  });

  it('rounds half up', () => {
    expect(roundHalfUp(5n, 10n)).toBe(1n);
    expect(roundHalfUp(4n, 10n)).toBe(0n);
    expect(roundHalfUp(15n, 10n)).toBe(2n);
  });
});

describe('provider cost conversion (once, at version creation)', () => {
  it('converts a source amount and FX rate to micro-paise', () => {
    expect(providerCostMicroPaise('1', '1')).toBe(1_000_000n); // ₹1 = 100 paise
    expect(providerCostMicroPaise('0.0123', '80.5')).toBe(990_150n); // 0.99015 rupees
    expect(providerCostMicroPaise('0.00000033', '1')).toBe(0n); // 0.33 µp rounds down
    expect(providerCostMicroPaise('0.0000005', '1')).toBe(1n); // 0.5 µp rounds up
  });
});

describe('tenant price (BILL-023)', () => {
  it('fixed markup adds paise and rounds up once', () => {
    expect(tenantPricePaise(785_000n, { type: 'fixed', paise: 10n })).toBe(89n); // 78.5 + 10 → 89
    expect(tenantPricePaise(780_000n, { type: 'fixed', paise: 0n })).toBe(78n);
  });

  it('bps markup is exact and rounds up once', () => {
    expect(tenantPricePaise(1_000_000n, { type: 'bps', bps: 1500 })).toBe(115n);
    expect(tenantPricePaise(1_000_001n, { type: 'bps', bps: 0 })).toBe(101n);
  });

  it('property: never below cost + markup, less than 1 paise above it, monotonic in markup', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        (c, b1, b2) => {
          const p = tenantPricePaise(c, { type: 'bps', bps: b1 });
          const exactTimes1e8 = c * (10_000n + BigInt(b1)); // price × 10^8
          expect(p * 100_000_000n >= exactTimes1e8).toBe(true);
          expect((p - 1n) * 100_000_000n < exactTimes1e8).toBe(true);
          const [lo, hi] = b1 <= b2 ? [b1, b2] : [b2, b1];
          expect(
            tenantPricePaise(c, { type: 'bps', bps: lo }) <=
              tenantPricePaise(c, { type: 'bps', bps: hi }),
          ).toBe(true);
          expect(isBelowCost(p, c)).toBe(false);
        },
      ),
    );
  });

  it('flags a below-cost price', () => {
    expect(isBelowCost(78n, 785_000n)).toBe(true);
    expect(isBelowCost(79n, 785_000n)).toBe(false);
  });
});

describe('tax and refund splits (NEEDS LEGAL REVIEW on rates and rules)', () => {
  it('tax on a credit rounds half up', () => {
    expect(taxOnCredit(50_000n, 1800)).toBe(9_000n);
    expect(taxOnCredit(333n, 1800)).toBe(60n); // 59.94 → 60
    expect(taxOnCredit(50_000n, 0)).toBe(0n);
    expect(() => taxOnCredit(1n, 10_001)).toThrow(RangeError);
  });

  it('refund tax portion rounds down; credit portion rounds up', () => {
    expect(refundTaxPortion(9_000n, 10_001n, 50_000n)).toBe(1_800n); // 1800.18 → 1800
    expect(creditPortion(59_000n, 50_000n, 59_000n)).toBe(50_000n);
    expect(creditPortion(1n, 50_000n, 59_000n)).toBe(1n);
  });

  it('property: refund portions never exceed what was paid', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 10n ** 9n }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (credit, rate, frac) => {
          const tax = taxOnCredit(credit, rate);
          const total = credit + tax;
          const r = (credit * BigInt(Math.floor(frac * 1000))) / 1000n;
          expect(r + refundTaxPortion(tax, r, credit) <= total).toBe(true);
          const x = (total * BigInt(Math.floor(frac * 1000))) / 1000n;
          expect(creditPortion(x, credit, total) <= credit).toBe(true);
        },
      ),
    );
  });
});

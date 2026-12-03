import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { bps, ceilDiv, formatINR, paise } from './money';

describe('paise', () => {
  it('accepts integers only', () => {
    expect(paise(199900)).toBe(199900n);
    expect(paise('199900')).toBe(199900n);
    expect(() => paise(1.5)).toThrow(RangeError);
    expect(() => paise('19.99')).toThrow(RangeError);
  });
});

describe('formatINR (en-IN, lakh grouping)', () => {
  it.each([
    [0n, '₹0.00'],
    [5n, '₹0.05'],
    [199900n, '₹1,999.00'],
    [10000000n, '₹1,00,000.00'],
    [1234567891n, '₹1,23,45,678.91'],
    [-50n, '−₹0.50'],
  ])('formats %s paise as %s', (input, expected) => {
    expect(formatINR(paise(input))).toBe(expected);
  });

  it('round-trips digits for any amount (no float precision loss)', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 15n }), (p) => {
        const digits = formatINR(paise(p)).replace(/[^\d]/g, '');
        expect(BigInt(digits)).toBe(p);
      }),
    );
  });
});

describe('ceilDiv', () => {
  it('rounds up exactly once', () => {
    expect(ceilDiv(10n, 5n)).toBe(2n);
    expect(ceilDiv(11n, 5n)).toBe(3n);
    expect(ceilDiv(0n, 5n)).toBe(0n);
  });

  it('is the smallest q with q*d >= n', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 18n }),
        fc.bigInt({ min: 1n, max: 10n ** 9n }),
        (n, d) => {
          const q = ceilDiv(n, d);
          expect(q * d >= n).toBe(true);
          expect((q - 1n) * d < n || q === 0n).toBe(true);
        },
      ),
    );
  });
});

describe('bps', () => {
  it('validates range and integrality', () => {
    expect(bps(1500)).toBe(1500);
    expect(() => bps(-1)).toThrow(RangeError);
    expect(() => bps(10.5)).toThrow(RangeError);
  });
});

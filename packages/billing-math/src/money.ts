/**
 * Integer money types (ADR-010, BR-004). Paise and micro-paise are bigint-backed brands;
 * floating point is never used for money. The posting engine and pricing functions are
 * added in Phase 5 (BILLING_DESIGN §2.1, §3.2).
 */

declare const PaiseBrand: unique symbol;
declare const MicroPaiseBrand: unique symbol;
declare const BpsBrand: unique symbol;

export type Paise = bigint & { readonly [PaiseBrand]: true };
export type MicroPaise = bigint & { readonly [MicroPaiseBrand]: true };
export type Bps = number & { readonly [BpsBrand]: true };

export const MICRO_PER_PAISE = 10_000n;
export const PAISE_PER_RUPEE = 100n;

export function paise(value: bigint | number | string): Paise {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    throw new RangeError(`paise must be a safe integer, got ${value}`);
  }
  if (typeof value === 'string' && !/^-?\d+$/.test(value)) {
    throw new RangeError(`paise must be an integer string, got "${value}"`);
  }
  return BigInt(value) as Paise;
}

export function microPaise(value: bigint | number | string): MicroPaise {
  return paise(value) as unknown as MicroPaise;
}

export function bps(value: number): Bps {
  if (!Number.isInteger(value) || value < 0 || value > 1_000_000) {
    throw new RangeError(`bps must be an integer between 0 and 1,000,000, got ${value}`);
  }
  return value as Bps;
}

const rupeeFormatter = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });

/** Formats paise as Indian rupees: 10000000n → "₹1,00,000.00" (NFR-019). Display only. */
export function formatINR(amount: Paise): string {
  const raw: bigint = amount;
  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const rupees = abs / PAISE_PER_RUPEE;
  const rest = abs % PAISE_PER_RUPEE;
  const formatted = `₹${rupeeFormatter.format(rupees)}.${rest.toString().padStart(2, '0')}`;
  return negative ? `−${formatted}` : formatted;
}

/** Ceiling division for non-negative bigints (the single rounding rule, BILLING_DESIGN §3.2). */
export function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new RangeError('denominator must be positive');
  if (numerator < 0n) throw new RangeError('numerator must be non-negative');
  return (numerator + denominator - 1n) / denominator;
}

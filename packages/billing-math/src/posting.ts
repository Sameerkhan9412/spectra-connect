/**
 * Ledger posting engine (SRS §5 posting table, BILLING_DESIGN §2.1). Pure functions over bigint
 * paise. Every money-changing transaction composes a list of ops, runs them through `postAll`
 * (which applies the outstanding rule, BR-029) and writes the resulting entries and the final
 * balances in one MongoDB transaction.
 *
 * Buckets: A available · R reserved · H holds (refundPending + dispute) · O outstanding.
 * Total effect of an entry: E = ΔA + ΔR + ΔH − ΔO.
 * Invariants: I1 every bucket ≥ 0 · I2 Σ deltas per bucket = balance · I3 Σ E = A + R + H − O.
 */

export interface Balances {
  available: bigint;
  reserved: bigint;
  refundPending: bigint;
  dispute: bigint;
  outstanding: bigint;
}

export const BUCKETS = [
  'available',
  'reserved',
  'refundPending',
  'dispute',
  'outstanding',
] as const;
export type Bucket = (typeof BUCKETS)[number];

export const ZERO_BALANCES: Readonly<Balances> = Object.freeze({
  available: 0n,
  reserved: 0n,
  refundPending: 0n,
  dispute: 0n,
  outstanding: 0n,
});

export const ENTRY_TYPES = [
  'RECHARGE_CREDIT',
  'ADJUSTMENT_CREDIT',
  'CHARGEBACK_REVERSAL',
  'RESERVE',
  'RELEASE',
  'SETTLE',
  'SETTLEMENT_REVERSAL',
  'REFUND_HOLD',
  'REFUND_HOLD_RELEASE',
  'REFUND_DEBIT',
  'REFUND_DEBIT_EXTERNAL',
  'DISPUTE_HOLD',
  'DISPUTE_HOLD_RELEASE',
  'CHARGEBACK_DEBIT',
  'ADJUSTMENT_DEBIT',
  'OUTSTANDING_CHARGE',
  'OUTSTANDING_SETTLED',
] as const;
export type EntryType = (typeof ENTRY_TYPES)[number];

/** One operation. `amount` is always > 0 unless stated otherwise. */
export type Op =
  | {
      type:
        | 'RECHARGE_CREDIT'
        | 'ADJUSTMENT_CREDIT'
        | 'CHARGEBACK_REVERSAL'
        | 'SETTLEMENT_REVERSAL'
        | 'RESERVE'
        | 'RELEASE'
        | 'REFUND_HOLD'
        | 'REFUND_HOLD_RELEASE'
        | 'REFUND_DEBIT'
        | 'REFUND_DEBIT_EXTERNAL'
        | 'DISPUTE_HOLD'
        | 'DISPUTE_HOLD_RELEASE'
        | 'ADJUSTMENT_DEBIT'
        | 'OUTSTANDING_CHARGE'
        | 'OUTSTANDING_SETTLED';
      amount: bigint;
    }
  /** p = final price (≥ 0); line = the reservation line amount (≥ 0; 0 for a late settlement). */
  | { type: 'SETTLE'; price: bigint; line: bigint }
  /** z = credit portion lost; y = amount held for the dispute (0 ≤ y ≤ z). */
  | { type: 'CHARGEBACK_DEBIT'; lost: bigint; held: bigint };

export interface Posting {
  type: EntryType;
  deltas: Balances;
  /** Total effect E (signed). */
  amount: bigint;
  after: Balances;
}

export class PostingError extends Error {
  constructor(
    readonly code: 'INSUFFICIENT_FUNDS' | 'OUTSTANDING_BALANCE' | 'INVALID_OP',
    message: string,
  ) {
    super(message);
    this.name = 'PostingError';
  }
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);

function d(partial: Partial<Balances>): Balances {
  return { ...ZERO_BALANCES, ...partial };
}

export function totalEffect(deltas: Balances): bigint {
  return (
    deltas.available + deltas.reserved + deltas.refundPending + deltas.dispute - deltas.outstanding
  );
}

/** A + R + H − O: what the ledger's Σ E must equal (I3). */
export function netPosition(b: Balances): bigint {
  return totalEffect(b);
}

function positive(x: bigint, what: string): void {
  if (x <= 0n) throw new PostingError('INVALID_OP', `${what} must be positive`);
}

function need(have: bigint, want: bigint, bucket: string): void {
  if (have < want) {
    throw new PostingError(
      bucket === 'available' ? 'INSUFFICIENT_FUNDS' : 'INVALID_OP',
      `${bucket} balance too low`,
    );
  }
}

function deltasFor(b: Balances, op: Op): Balances {
  switch (op.type) {
    case 'RECHARGE_CREDIT':
    case 'ADJUSTMENT_CREDIT':
    case 'CHARGEBACK_REVERSAL':
    case 'SETTLEMENT_REVERSAL':
      positive(op.amount, op.type);
      return d({ available: op.amount });
    case 'RESERVE':
      positive(op.amount, op.type);
      // I4 / BR-029: no new reservation while an amount is owed.
      if (b.outstanding > 0n) throw new PostingError('OUTSTANDING_BALANCE', 'amount owed');
      need(b.available, op.amount, 'available');
      return d({ available: -op.amount, reserved: op.amount });
    case 'RELEASE':
      positive(op.amount, op.type);
      need(b.reserved, op.amount, 'reserved');
      return d({ available: op.amount, reserved: -op.amount });
    case 'SETTLE': {
      const { price: p, line } = op;
      if (p < 0n || line < 0n) throw new PostingError('INVALID_OP', 'SETTLE amounts must be ≥ 0');
      if (p === 0n && line === 0n) throw new PostingError('INVALID_OP', 'empty SETTLE');
      need(b.reserved, line, 'reserved');
      if (p <= line) return d({ available: line - p, reserved: -line });
      const extra = p - line;
      const fromAvailable = min(extra, b.available);
      return d({
        available: -fromAvailable,
        reserved: -line,
        outstanding: max(0n, extra - fromAvailable),
      });
    }
    case 'REFUND_HOLD':
      positive(op.amount, op.type);
      need(b.available, op.amount, 'available');
      return d({ available: -op.amount, refundPending: op.amount });
    case 'REFUND_HOLD_RELEASE':
      positive(op.amount, op.type);
      need(b.refundPending, op.amount, 'refundPending');
      return d({ available: op.amount, refundPending: -op.amount });
    case 'REFUND_DEBIT':
      positive(op.amount, op.type);
      need(b.refundPending, op.amount, 'refundPending');
      return d({ refundPending: -op.amount });
    case 'REFUND_DEBIT_EXTERNAL':
    case 'ADJUSTMENT_DEBIT': {
      positive(op.amount, op.type);
      const fromAvailable = min(op.amount, b.available);
      return d({ available: -fromAvailable, outstanding: op.amount - fromAvailable });
    }
    case 'DISPUTE_HOLD':
      positive(op.amount, op.type);
      need(b.available, op.amount, 'available');
      return d({ available: -op.amount, dispute: op.amount });
    case 'DISPUTE_HOLD_RELEASE':
      positive(op.amount, op.type);
      need(b.dispute, op.amount, 'dispute');
      return d({ available: op.amount, dispute: -op.amount });
    case 'CHARGEBACK_DEBIT': {
      const { lost: z, held: y } = op;
      positive(z, 'CHARGEBACK_DEBIT lost');
      if (y < 0n || y > z) throw new PostingError('INVALID_OP', 'held must be within 0..lost');
      need(b.dispute, y, 'dispute');
      const fromAvailable = min(z - y, b.available);
      return d({
        available: -fromAvailable,
        dispute: -y,
        outstanding: z - y - fromAvailable,
      });
    }
    case 'OUTSTANDING_CHARGE':
      positive(op.amount, op.type);
      return d({ outstanding: op.amount });
    case 'OUTSTANDING_SETTLED':
      positive(op.amount, op.type);
      need(b.available, op.amount, 'available');
      need(b.outstanding, op.amount, 'outstanding');
      return d({ available: -op.amount, outstanding: -op.amount });
  }
}

function apply(b: Balances, deltas: Balances): Balances {
  const after = {
    available: b.available + deltas.available,
    reserved: b.reserved + deltas.reserved,
    refundPending: b.refundPending + deltas.refundPending,
    dispute: b.dispute + deltas.dispute,
    outstanding: b.outstanding + deltas.outstanding,
  };
  assertNonNegative(after);
  return after;
}

/** I1: every bucket ≥ 0. */
export function assertNonNegative(b: Balances): void {
  for (const k of BUCKETS) {
    if (b[k] < 0n) throw new PostingError('INVALID_OP', `${k} would be negative`);
  }
}

/** Posts one op. Throws PostingError (state unchanged) when the op is not allowed. */
export function post(b: Balances, op: Op): Posting {
  const deltas = deltasFor(b, op);
  return { type: op.type, deltas, amount: totalEffect(deltas), after: apply(b, deltas) };
}

/**
 * Posts ops in order and applies the outstanding rule (BR-029): after any entry that increases
 * available while an amount is owed, OUTSTANDING_SETTLED(min(A, O)) follows immediately.
 */
export function postAll(b: Balances, ops: readonly Op[]): { postings: Posting[]; after: Balances } {
  const postings: Posting[] = [];
  let cur = b;
  for (const op of ops) {
    const p = post(cur, op);
    postings.push(p);
    cur = p.after;
    if (p.deltas.available > 0n && cur.outstanding > 0n && cur.available > 0n) {
      const s = post(cur, {
        type: 'OUTSTANDING_SETTLED',
        amount: min(cur.available, cur.outstanding),
      });
      postings.push(s);
      cur = s.after;
    }
  }
  return { postings, after: cur };
}

/** Sums deltas and effects of a ledger (for I2/I3 checks and reconciliation). */
export function sumPostings(postings: readonly Pick<Posting, 'deltas' | 'amount'>[]): {
  buckets: Balances;
  total: bigint;
} {
  const buckets = { ...ZERO_BALANCES };
  let total = 0n;
  for (const p of postings) {
    for (const k of BUCKETS) buckets[k] += p.deltas[k];
    total += p.amount;
  }
  return { buckets, total };
}

/** I2 + I3 against materialized balances. Returns the list of violations (empty when sound). */
export function invariantViolations(
  balances: Balances,
  ledger: { buckets: Balances; total: bigint },
): string[] {
  const out: string[] = [];
  for (const k of BUCKETS) {
    if (balances[k] < 0n) out.push(`I1 ${k} negative`);
    if (ledger.buckets[k] !== balances[k]) out.push(`I2 ${k}`);
  }
  if (ledger.total !== netPosition(balances)) out.push('I3 total');
  return out;
}

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  BUCKETS,
  invariantViolations,
  netPosition,
  post,
  postAll,
  PostingError,
  sumPostings,
  ZERO_BALANCES,
  type Balances,
  type Op,
  type Posting,
} from './posting';

const B = (p: Partial<Balances> = {}): Balances => ({ ...ZERO_BALANCES, ...p });

describe('posting table rows (SRS §5)', () => {
  const start = B({ available: 1000n, reserved: 500n, refundPending: 200n, dispute: 100n });
  it.each<[string, Op, Partial<Balances>, bigint]>([
    ['RECHARGE_CREDIT', { type: 'RECHARGE_CREDIT', amount: 50n }, { available: 50n }, 50n],
    ['RESERVE', { type: 'RESERVE', amount: 300n }, { available: -300n, reserved: 300n }, 0n],
    ['RELEASE', { type: 'RELEASE', amount: 300n }, { available: 300n, reserved: -300n }, 0n],
    [
      'SETTLE p<line',
      { type: 'SETTLE', price: 80n, line: 100n },
      { available: 20n, reserved: -100n },
      -80n,
    ],
    ['SETTLE p=line', { type: 'SETTLE', price: 100n, line: 100n }, { reserved: -100n }, -100n],
    [
      'SETTLE p>line',
      { type: 'SETTLE', price: 130n, line: 100n },
      { available: -30n, reserved: -100n },
      -130n,
    ],
    ['late SETTLE', { type: 'SETTLE', price: 70n, line: 0n }, { available: -70n }, -70n],
    ['SETTLEMENT_REVERSAL', { type: 'SETTLEMENT_REVERSAL', amount: 70n }, { available: 70n }, 70n],
    [
      'REFUND_HOLD',
      { type: 'REFUND_HOLD', amount: 400n },
      { available: -400n, refundPending: 400n },
      0n,
    ],
    [
      'REFUND_HOLD_RELEASE',
      { type: 'REFUND_HOLD_RELEASE', amount: 200n },
      { available: 200n, refundPending: -200n },
      0n,
    ],
    ['REFUND_DEBIT', { type: 'REFUND_DEBIT', amount: 200n }, { refundPending: -200n }, -200n],
    [
      'REFUND_DEBIT_EXTERNAL',
      { type: 'REFUND_DEBIT_EXTERNAL', amount: 1200n },
      { available: -1000n, outstanding: 200n },
      -1200n,
    ],
    [
      'DISPUTE_HOLD',
      { type: 'DISPUTE_HOLD', amount: 100n },
      { available: -100n, dispute: 100n },
      0n,
    ],
    [
      'DISPUTE_HOLD_RELEASE',
      { type: 'DISPUTE_HOLD_RELEASE', amount: 100n },
      { available: 100n, dispute: -100n },
      0n,
    ],
    [
      'CHARGEBACK_DEBIT',
      { type: 'CHARGEBACK_DEBIT', lost: 1200n, held: 100n },
      { available: -1000n, dispute: -100n, outstanding: 100n },
      -1200n,
    ],
    ['ADJUSTMENT_DEBIT', { type: 'ADJUSTMENT_DEBIT', amount: 30n }, { available: -30n }, -30n],
    ['OUTSTANDING_CHARGE', { type: 'OUTSTANDING_CHARGE', amount: 30n }, { outstanding: 30n }, -30n],
  ])('%s', (_name, op, deltas, effect) => {
    const p = post(start, op);
    expect(p.deltas).toEqual(B(deltas));
    expect(p.amount).toBe(effect);
    expect(netPosition(p.after) - netPosition(start)).toBe(effect);
  });

  it('SETTLE above line with too little available puts the rest into outstanding', () => {
    const p = post(B({ available: 10n, reserved: 100n }), {
      type: 'SETTLE',
      price: 150n,
      line: 100n,
    });
    expect(p.deltas).toEqual(B({ available: -10n, reserved: -100n, outstanding: 40n }));
    expect(p.amount).toBe(-150n);
  });

  it('refuses ops that would break I1 or I4, leaving state unchanged', () => {
    expect(() => post(B({ available: 10n }), { type: 'RESERVE', amount: 11n })).toThrow(
      PostingError,
    );
    expect(() =>
      post(B({ available: 10n, outstanding: 1n }), { type: 'RESERVE', amount: 1n }),
    ).toThrow(/amount owed/);
    expect(() => post(B(), { type: 'RELEASE', amount: 1n })).toThrow(PostingError);
    expect(() => post(B({ reserved: 5n }), { type: 'SETTLE', price: 1n, line: 6n })).toThrow(
      PostingError,
    );
    expect(() => post(B(), { type: 'RECHARGE_CREDIT', amount: 0n })).toThrow(PostingError);
    expect(() => post(B({ available: 5n }), { type: 'REFUND_HOLD', amount: 6n })).toThrow(
      PostingError,
    );
    expect(() =>
      post(B({ dispute: 5n }), { type: 'CHARGEBACK_DEBIT', lost: 4n, held: 5n }),
    ).toThrow(PostingError);
    expect(() =>
      post(B({ available: 5n, outstanding: 3n }), { type: 'OUTSTANDING_SETTLED', amount: 4n }),
    ).toThrow(PostingError);
  });

  it('insufficient available is reported as INSUFFICIENT_FUNDS', () => {
    try {
      post(B({ available: 1n }), { type: 'RESERVE', amount: 2n });
      expect.unreachable();
    } catch (err) {
      expect((err as PostingError).code).toBe('INSUFFICIENT_FUNDS');
    }
  });
});

describe('outstanding rule (BR-029)', () => {
  it('a credit first settles the amount owed, in the same posting list', () => {
    const { postings, after } = postAll(B({ outstanding: 300n }), [
      { type: 'RECHARGE_CREDIT', amount: 1000n },
    ]);
    expect(postings.map((p) => p.type)).toEqual(['RECHARGE_CREDIT', 'OUTSTANDING_SETTLED']);
    expect(after).toEqual(B({ available: 700n }));
  });

  it('a partial credit leaves the remainder owed', () => {
    const { after } = postAll(B({ outstanding: 300n }), [
      { type: 'RECHARGE_CREDIT', amount: 100n },
    ]);
    expect(after).toEqual(B({ outstanding: 200n }));
  });

  it('a release also settles the amount owed', () => {
    const { postings } = postAll(B({ reserved: 50n, outstanding: 20n }), [
      { type: 'RELEASE', amount: 50n },
    ]);
    expect(postings.map((p) => p.type)).toEqual(['RELEASE', 'OUTSTANDING_SETTLED']);
  });

  it('transfers out of available do not trigger it', () => {
    const { postings } = postAll(B({ available: 50n, outstanding: 0n }), [
      { type: 'REFUND_HOLD', amount: 10n },
    ]);
    expect(postings).toHaveLength(1);
  });
});

/** Random valid op for the current balances (fast-check), or null when none applies. */
function opArb(b: Balances): fc.Arbitrary<Op> {
  const amt = (max: bigint) => fc.bigInt({ min: 1n, max: max < 1n ? 1n : max });
  const choices: fc.Arbitrary<Op>[] = [
    amt(1_000_000n).map((amount) => ({ type: 'RECHARGE_CREDIT', amount })),
    amt(1_000n).map((amount) => ({ type: 'ADJUSTMENT_CREDIT', amount })),
    amt(1_000n).map((amount) => ({ type: 'ADJUSTMENT_DEBIT', amount })),
    amt(1_000n).map((amount) => ({ type: 'OUTSTANDING_CHARGE', amount })),
    amt(1_000n).map((amount) => ({ type: 'SETTLEMENT_REVERSAL', amount })),
    amt(5_000n).map((amount) => ({ type: 'REFUND_DEBIT_EXTERNAL', amount })),
    fc.bigInt({ min: 1n, max: 2_000n }).map((price) => ({ type: 'SETTLE', price, line: 0n })),
  ];
  if (b.available > 0n) {
    if (b.outstanding === 0n)
      choices.push(amt(b.available).map((amount) => ({ type: 'RESERVE', amount })));
    choices.push(amt(b.available).map((amount) => ({ type: 'REFUND_HOLD', amount })));
    choices.push(amt(b.available).map((amount) => ({ type: 'DISPUTE_HOLD', amount })));
  }
  if (b.reserved > 0n) {
    choices.push(amt(b.reserved).map((amount) => ({ type: 'RELEASE', amount })));
    choices.push(
      fc
        .tuple(amt(b.reserved), fc.bigInt({ min: 0n, max: 3n * b.reserved }))
        .map(([line, price]) => ({ type: 'SETTLE', price, line })),
    );
  }
  if (b.refundPending > 0n) {
    choices.push(amt(b.refundPending).map((amount) => ({ type: 'REFUND_DEBIT', amount })));
    choices.push(amt(b.refundPending).map((amount) => ({ type: 'REFUND_HOLD_RELEASE', amount })));
  }
  if (b.dispute > 0n) {
    choices.push(amt(b.dispute).map((amount) => ({ type: 'DISPUTE_HOLD_RELEASE', amount })));
    choices.push(
      fc
        .tuple(fc.bigInt({ min: 0n, max: b.dispute }), fc.bigInt({ min: 0n, max: 5_000n }))
        .map(([held, extra]) => ({ type: 'CHARGEBACK_DEBIT', held, lost: held + extra + 1n })),
    );
  }
  return fc.oneof(...choices);
}

describe('invariants I1–I3 over random op sequences (property)', () => {
  it('hold after every step', () => {
    fc.assert(
      fc.property(fc.infiniteStream(fc.nat()), fc.integer({ min: 1, max: 60 }), (seeds, steps) => {
        let b = B();
        const ledger: Posting[] = [];
        const it = seeds[Symbol.iterator]();
        for (let i = 0; i < steps; i++) {
          const seed = it.next().value as number;
          const [op] = fc.sample(opArb(b), { seed, numRuns: 1 });
          const { postings, after } = postAll(b, [op!]);
          ledger.push(...postings);
          b = after;
          for (const k of BUCKETS) expect(b[k] >= 0n).toBe(true);
          expect(invariantViolations(b, sumPostings(ledger))).toEqual([]);
          // Outstanding rule: never both spendable funds and an amount owed after a credit.
          if (postings.some((p) => p.deltas.available > 0n)) {
            expect(b.available === 0n || b.outstanding === 0n).toBe(true);
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  it('a rejected op never changes state', () => {
    fc.assert(
      fc.property(
        fc.record({
          available: fc.bigInt({ min: 0n, max: 100n }),
          reserved: fc.bigInt({ min: 0n, max: 100n }),
          refundPending: fc.bigInt({ min: 0n, max: 100n }),
          dispute: fc.bigInt({ min: 0n, max: 100n }),
          outstanding: fc.bigInt({ min: 0n, max: 100n }),
        }),
        fc.bigInt({ min: 101n, max: 1000n }),
        (b, x) => {
          const snapshot = { ...b };
          for (const type of [
            'RESERVE',
            'RELEASE',
            'REFUND_HOLD',
            'REFUND_DEBIT',
            'DISPUTE_HOLD',
          ] as const) {
            expect(() => post(b, { type, amount: x })).toThrow(PostingError);
          }
          expect(b).toEqual(snapshot);
        },
      ),
    );
  });
});

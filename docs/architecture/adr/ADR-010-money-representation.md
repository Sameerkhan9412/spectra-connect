# ADR-010: Integer money: paise, micro-paise and basis points

**Status:** Accepted (Gate 2, D-031) · **Date:** 02-12-2026 · **Requirements:** BR-004, BILL-022/023

## Decision
- Wallet, ledger, orders, payments, refunds: **paise** stored as MongoDB `Long` (Int64), handled as TypeScript `bigint` in `packages/billing-math` and the billing module. JSON APIs serialize amounts as integer strings or safe integers with an explicit `…Paise` suffix (values stay far below 2^53, but the type stays explicit).
- Provider costs: **micro-paise** (1/10,000 paise) `Long`, so fractional provider rates are exact.
- Percentages: **basis points** `Int32`.
- One rounding point: tenant price per message, rounded up to the paise (BILLING_DESIGN §3.2); tax on recharges rounded half-up [PROVISIONAL, NEEDS LEGAL REVIEW].
- Forbidden: `Double`/`Decimal128`/JS `number` arithmetic for money; enforced by branded types (`Paise`, `MicroPaise`, `Bps`), a lint rule and property tests.
- Display only: `Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' })` on converted values (₹1,999.00, lakh grouping).

## Consequences
- + Exact arithmetic; simple invariant checks.
- − Conversions at boundaries need care; covered by unit tests.

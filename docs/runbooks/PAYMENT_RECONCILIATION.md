# Payment reconciliation (Razorpay)

| Field | Value |
|---|---|
| Applies to | Razorpay **test mode** today (D-076, D-077); the same checks apply to live mode once approved |
| Source of truth | MongoDB (wallets, `wallet_ledger`, `payment_orders`, `payments`, `refunds`) for our side; Razorpay's API for theirs |
| Rule | **Never edit financial records to make the numbers match.** Every difference becomes a reconciliation case and is resolved through an audited path |

## 1. How payments and refunds finish without webhooks

No public tunnel exists in development (P6-3), so Razorpay's webhooks never reach us. Three paths finish money movements instead. All of them use the same handlers as a verified webhook, so money moves once whichever arrives first.

| Path | When it runs | What it does |
|---|---|---|
| Checkout confirmation | The customer's browser returns from Razorpay | Verifies the checkout signature, then fetches the payment from Razorpay before crediting |
| Order sweeper (`sweepPaymentOrders`) | Every 5 minutes (worker job `payments.sweep`) | Orders `created`/`attempted`/`expired`, younger than 7 days, of the **current provider**: fetches their payments; credits a captured one once; records failed ones; marks unpaid orders `expired` after 30 minutes. An expired order that is paid later is still credited (FS-45) |
| Refund sweeper (`sweepSubmittedRefunds`, 6d) | Same job, right after the order sweeper | `submitted` refunds of the current provider, at least 2 minutes since their last change: fetches the refund; `processed` debits the hold, `failed` releases it. Audits and cases record `via: sweeper` |

Razorpay does **not** expire unpaid orders (PROVIDER_FACTS P7). An abandoned order can be paid later; the sweeper credits it if that happens within 7 days. After 7 days only a webhook would credit it (risk R53).

## 2. The read-only reconciliation tool

`apps/worker/src/scripts/verify-6d-session.ts` compares one organization's records with Razorpay's.

```powershell
. .\scripts\dev-env.ps1
pnpm --filter @spectra/worker reconcile:razorpay -- <owner email>            # ours + Razorpay
pnpm --filter @spectra/worker reconcile:razorpay -- <owner email> --db-only  # ours only (no API calls)
```

| Property | Guarantee |
|---|---|
| Read-only | Razorpay calls go through a wrapper that refuses every method except GET. MongoDB is only read (`find`/`findOne`); no application service is called, no index is built |
| Environment | Refuses `APP_ENV` production/staging, `NODE_ENV=production`, any provider except `razorpay-test`, a non-`rzp_test_` key, test or system databases, and any database not named like `spectra-…`/`spectra_…` (or containing prod/stag/live) |
| Output | Paise amounts, statuses and provider IDs only. Never keys, connection strings, emails or personal data. Errors pass through `redactUris` |
| Rate limit | About 0.4 s between Razorpay calls. Razorpay returned HTTP 429 to rapid polling (P12): poll with `--db-only` and call Razorpay once at the end |
| Prerequisites | `.env.local` with `MONGODB_URI`, `PAYMENTS_PROVIDER=razorpay-test`, test keys; the organization's owner email |

**Reading the output:** `CHECK recharge credits=N credited orders=N: one credit per paid order` must hold. Every Razorpay `paid` order must be `credited` on our side, and every Razorpay `captured` payment must appear as ours with `credited=true`. Refunds must show the same status and amount on both sides, with `carriesOurRefundId=true`.

## 3. What to do with differences

| Difference | Meaning | Action |
|---|---|---|
| Razorpay `paid`, ours `created`/`attempted`/`expired` | Sweeper not run yet, or the order is older than 7 days | Wait one sweep (5 min). If older than 7 days, open a `captured_not_credited` case; do not credit by hand |
| Razorpay `created`, ours `expired` | Abandoned order; normal | None. It stays creditable for 7 days if paid |
| Razorpay payment `failed`, ours `failed`, no credit | Normal failed payment | None |
| Refund `processed` at Razorpay, ours `submitted` | Refund sweeper not run yet | Wait one sweep |
| Refund amount differs | Case `refund_amount_mismatch`; the refund is flagged `needsReview`, so the sweeper stops; the hold stays (R51) | Escalate to engineering; no admin release path yet |
| Refund `approved` with no provider refund ID, and a dead `payments.refund_submit` job | Submit failed after retries (R52) | Check Razorpay for a refund whose `receipt` equals our refund ID before any retry; replay the dead job only if none exists (the idempotency header makes a replay safe) |
| Two recharge credits for one order | Must never happen (ledger key `recharge:{orderId}`) | Stop; incident |

## 4. Evidence from the 6d test-mode session (05-12-2026)

| Order (Razorpay) | Razorpay | Ours | Notes |
|---|---|---|---|
| `order_U8GU0Sp6OuZpBI` | paid ₹590, payment captured | credited ₹500 once; payment partially refunded ₹118 | Checkout confirmation path |
| `order_U8GV3BUtlN3iAm` | attempted, payment failed | expired; payment recorded `failed`; no credit | Failure chosen on the demo bank page |
| `order_U8GQGg1Nf3E75K` | paid ₹590 (paid **after** our expiry) | credited ₹500 once by the sweeper | Delayed-payment test: no browser confirmation, no webhook |
| `order_U8GR6YlkxBrgMN`, `order_U8GRoAj2hfHK1F`, `order_U8GT3BDyPqSg2Y` | created, unpaid | expired; no payment; no credit | Abandoned while the session driver was being adjusted. Still payable at Razorpay (P7); creditable for 7 days if paid |
| Refund `rfnd_U8Ga7pozekMfM4` | processed ₹118, receipt = our refund ID | processed; ₹100 debited from the hold | Finished by the refund sweeper |

Final wallet: available ₹900 (two ₹500 credits − ₹100 refund), nothing held. Ledger: RECHARGE_CREDIT, REFUND_HOLD, REFUND_DEBIT, RECHARGE_CREDIT. Two credits for two paid orders.

## 5. Escalation

Open reconciliation cases are listed in the admin console (Cases). A case is closed only by a recorded decision; money moves only through the audited admin paths (refund decision, wallet adjustment with approval, uncertain-send decision). Anything that would need a direct database edit is an incident for engineering, not an operator task.

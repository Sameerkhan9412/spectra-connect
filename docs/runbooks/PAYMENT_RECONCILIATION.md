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
| Order sweeper (`sweepPaymentOrders`) | Every 5 minutes (worker job `payments.sweep`) | Uncredited orders of **any age** of the **current provider** (checked every 5 min on day 1, then hourly to day 7, daily to day 30, weekly to day 180, then monthly): fetches their payments; credits a captured one once; records failed ones; marks unpaid orders `expired` after 30 minutes. An expired order that is paid later is still credited (FS-45). A failing order or unreadable record opens a case and does not stop the others |
| Refund sweeper (`sweepSubmittedRefunds`, 6d) | Same job, right after the order sweeper | `submitted` refunds of the current provider, at least 2 minutes since their last change: fetches the refund; `processed` debits the hold, `failed` releases it. Audits and cases record `via: sweeper` |

Razorpay does **not** expire unpaid orders (PROVIDER_FACTS P7). An abandoned order can be paid later; the sweeper keeps checking it, less often as it ages, so a delayed payment may take up to the current interval to appear if no webhook arrives.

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
| Razorpay `paid`, ours `created`/`attempted`/`expired` | Sweeper not run yet for this order | Wait for its next check (up to 30 days for very old orders; the result page also checks on demand). Do not credit by hand |
| Razorpay `created`, ours `expired` | Abandoned order; normal | None. It stays creditable if paid |
| Razorpay payment `failed`, ours `failed`, no credit | Normal failed payment | None |
| Refund `processed` at Razorpay, ours `submitted` | Refund sweeper not run yet | Wait one sweep |
| Refund amount differs | Case `refund_amount_mismatch`; the refund is flagged `needsReview`, so the sweeper stops; the hold stays (R51) | Admin console → Cases: request **Resolve a refund amount mismatch**; a second administrator approves (§6) |
| Refund `approved` with no provider refund ID, and a dead `payments.refund_submit` job | Submit failed after retries | The monitor adopts a Razorpay refund with our receipt automatically. If Razorpay has none, either replay the dead job (it asks Razorpay first) or release the hold through §6 |
| Two recharge credits for one order | Must never happen (ledger key `recharge:{orderId}`) | Stop; incident |

## 4. Evidence from the 6d test-mode session (05-12-2026)

| Order (Razorpay) | Razorpay | Ours | Notes |
|---|---|---|---|
| `order_U8GU0Sp6OuZpBI` | paid ₹590, payment captured | credited ₹500 once; payment partially refunded ₹118 | Checkout confirmation path |
| `order_U8GV3BUtlN3iAm` | attempted, payment failed | expired; payment recorded `failed`; no credit | Failure chosen on the demo bank page |
| `order_U8GQGg1Nf3E75K` | paid ₹590 (paid **after** our expiry) | credited ₹500 once by the sweeper | Delayed-payment test: no browser confirmation, no webhook |
| `order_U8GR6YlkxBrgMN`, `order_U8GRoAj2hfHK1F`, `order_U8GT3BDyPqSg2Y` | created, unpaid | expired; no payment; no credit | Abandoned while the session driver was being adjusted. Still payable at Razorpay (P7); creditable if paid |
| Refund `rfnd_U8Ga7pozekMfM4` | processed ₹118, receipt = our refund ID | processed; ₹100 debited from the hold | Finished by the refund sweeper |

Final wallet: available ₹900 (two ₹500 credits − ₹100 refund), nothing held. Ledger: RECHARGE_CREDIT, REFUND_HOLD, REFUND_DEBIT, RECHARGE_CREDIT. Two credits for two paid orders.

## 5. Escalation

Open reconciliation cases are listed in the admin console (Cases). A case is closed only by a recorded decision; money moves only through the audited admin paths (refund decision, wallet adjustment with approval, uncertain-send decision, two-person money decision). Anything that would need a direct database edit is an incident for engineering, not an operator task.

## 6. Refunds that cannot finish by themselves (D-078)

| Age of an unfinished refund (defaults) | What happens |
|---|---|
| 24 h (`REFUND_WARN_HOURS`) | `refund_stuck` case, priority warning |
| 72 h (`REFUND_ESCALATE_HOURS`) | Priority billing administrator; email to billing contacts |
| 7 days (`REFUND_URGENT_HOURS`) | High priority; email to all administrators |

These are internal thresholds, not Razorpay settlement promises: normal refunds can take 5–7 working days (P14). A refund that is only `pending` at Razorpay needs no action but checking; the sweeper completes it.

**Two-person decisions** (Cases page). Both administrators need MFA and re-authentication.

1. First administrator: open the case, give the support ticket reference and the reason, **Request approval**. The system reads Razorpay itself and shows the effect. Nothing moves.
2. Second administrator: check the ticket and the Razorpay dashboard, tick the confirmation, approve or reject.

| Decision | Allowed when | Effect |
|---|---|---|
| Resolve amount mismatch | Razorpay reports the refund `processed` or `failed` | Debits the credit portion of what Razorpay really refunded and releases the rest of the hold (or takes the excess from the available balance, or records it as owed); `failed` releases the hold |
| Release a never-sent refund | No provider ID, older than the warning age, no submit job active, and the complete Razorpay list has no refund with our receipt | Releases the hold; the refund is marked failed |

If Razorpay's record changes between request and approval, the approval is refused: reject and request again. Requests expire after the adjustment expiry period. Never edit records by hand.

**Not covered:** a payment with more than 100 refunds cannot have absence proven (the list is treated as incomplete), and a case of kind `refund_provider_ambiguous`, `order_check_failing` or `payment_record_unreadable` needs investigation by a person.

# Phase 5e reviews — billing (wallet, ledger, pricing, payments test mode)

- **Reviewers:** independent `security-reviewer` and `billing-integrity-reviewer` project agents (read-only), 03-12-2026
- **Scope:** commits `8cd8ef8`, `eeef78a`, `1c6ffea` (diff against `deb79e5`)
- **Reviewer execution:**
  - Security: payments 9, billing-math 47 and core 88 tests passed; billing integration tests run verbose.
  - Billing integrity: billing-math 47 and core billing 18 tests passed.
  - Neither reviewer ran `pnpm verify` or E2E. Every finding came from reading the code.
- **Fixes:** verified by `pnpm verify` (222 tests, including 7 new regression tests in `billing.integration.test.ts`), Playwright E2E (34 passed, 6 skipped by design) and `pnpm audit` (clean).

## Billing integrity (1 High, 2 Medium, 12 Low)

| ID | Sev | Finding | Resolution | Test |
|---|---|---|---|---|
| 5e-B01 | High | A processed provider refund could be dropped silently. A retried refund creation could create a second provider refund, or a refund marked failed could later be processed; the event was then ignored with no debit and no case | Our refund matches an event only while it is in flight and has no other provider refund ID; any other processed refund is debited (credit portion) as an outside-platform refund and opens a case. A non-retryable error on a retry no longer releases the hold; it opens `refund_submit_ambiguous` for an operator | Yes |
| 5e-B02 | Medium | Provider status `refunded` was credited as captured | Credit only for `captured` with nothing refunded; otherwise the payment is recorded and `refunded_before_credit` opened | Yes (2 cases) |
| 5e-B03 | Medium | Refunds, external refunds and chargebacks of payments that never credited the wallet (extra or mismatched payments) debited the wallet | Uncredited payments: refundable 0, wallet part 0, dispute portion 0. Their refund is handled from the case by an operator (provider-only refund path with the 5i admin console) | Yes |
| 5e-B04 | Low | Dispute→disputed update used a stale version and ignored the result; a refund during a dispute dropped `priorStatus` | Version re-read in the transaction, result checked; `priorStatus` kept and updated while disputed | Covered |
| 5e-B05 | Low | Won after lost did not reverse the chargeback | `CHARGEBACK_REVERSAL` keyed `chargeback-reversal:{disputeId}` | Yes |
| 5e-B06 | Low | Rounded-up credit portions were not capped cumulatively | Capped at the payment's unrefunded credit amount | Covered |
| 5e-B07 | Low | No `reversed` line state; late charges could not be reversed | `reversed` added (SM-003); late settlements recorded on the line and reversible | Yes |
| 5e-B08 | Low | Deadline release did not re-check the deadline in the transaction; case kind from a stale read | Re-checked in the transaction; case kind from the fresh read. Setting the delivery-wait deadline at submission comes with messaging (5f/5g) | Yes |
| 5e-B09 | Low | Cancelling from past_due never reached `cancelled`; renewal query could starve; no refund path for payments on cancelled subscriptions | Past-due cancellation is immediate (blocks reservations); due transitions fetched first, oldest first; cancelled-subscription payments stay a case for the operator (5i) | Yes (a) |
| 5e-B10 | Low | Reconciliation reads were not one snapshot; I5 not checked | One read-only snapshot transaction; I5 checked per reservation. R-b arrives with message settlement (5f) | Existing tests |
| 5e-B11 | Low | Every duplicate-key error was treated as "already credited" | Only ledger replays count as applied; other duplicate-key races re-run the credit (max 3) | Concurrency test |
| 5e-B12 | Low | The sweeper could capture extra authorized payments after the order was credited | Extra authorized payments are not captured once the order is credited | — |
| 5e-B13 | Low | The 50-parallel test never hit the funds boundary; scenario tests missing | Test now funds exactly 25 of 50 sends; tests added for B01/B02/B03/B05/B07/B09 | Yes |
| 5e-B14 | Low | Ledger append-only only at query level | `save()` of an existing entry and document `deleteOne()` are blocked too (DB-level role in Phase 9) | Yes |
| 5e-B15 | Low | A billed category without a snapshot rate made settlement fail forever | Charges the reserved amount and opens `settle_category_unpriced` | — |

## Security (1 Medium, 7 Low, 1 Info)

| ID | Sev | Finding | Resolution | Test |
|---|---|---|---|---|
| 5e-S01 | Medium | Same as 5e-B02 (refunded payment credited, e.g. via the checkout hint) | See 5e-B02 | Yes |
| 5e-S02 | Low | Checkout hint unthrottled (provider API rate-limit exhaustion) | No provider call once credited; one check per order per 10 s shared with polling | — |
| 5e-S03 | Low | Event-ID header not signed: a leaked body could be replayed under new IDs | The signed body is deduplicated too (sha256, unique per source) | Yes |
| 5e-S04 | Low | Admins (ledger view-only) could trigger captures and simulated payments | Paying and provider checks need `wallet.recharge` / `subscription.pay` by order purpose; others see status only | Yes |
| 5e-S05 | Low | Request paths used the `webhook-processor` cross-tenant lookup; audit lacked the user | Request paths pass the tenant-scoped order; the triggering user is recorded in the credit audit | — |
| 5e-S06 | Low | Mock payments allowed with a real WhatsApp provider (self-funded real sends) | Config refuses `PAYMENTS_PROVIDER=mock` unless `WHATSAPP_PROVIDER=mock` | Config test |
| 5e-S07 | Low | Platform audit written outside the refund/pricing transaction | Written in the same transaction | — |
| 5e-S08 | Low (latent) | `sourceUrl` accepted any scheme | https only; official host checked at creation | Yes |
| 5e-S09 | Info | Razorpay checkout script loaded without script-src CSP/SRI | Accepted for now; allow-list `checkout.razorpay.com` when the nonce CSP lands (tracked) | — |
| note | — | Non-string server-action arguments caused INTERNAL log noise | `typeof` guard added | — |

**Not checked by the reviewers:** real Razorpay behaviour ([VERIFY]), the E2E suite, campaign reservations and batched settlement (5f), adjustments (5i), server-action CSRF/origin handling in Next.js.

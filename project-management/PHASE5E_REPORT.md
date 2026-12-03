# Phase 5e checkpoint report — billing (wallet, ledger, pricing, payments test mode)

**Date:** 03-12-2026 · **Commits:** `8cd8ef8`, `eeef78a`, `1c6ffea`, `913d0ee` (review fixes) · **Status:** awaiting approval · **Approval that started it:** D-047

## Delivered
- **Posting engine** (`@spectra/billing-math`):
  - One pure function for every SRS §5 entry type, plus the outstanding rule (BR-029).
  - Invariant checks I1–I3 and property tests over random operation sequences.
  - Exact price, FX, GST and refund-split arithmetic: integers only, with a single rounding point for the tenant price (BILL-023).
- **Wallet and ledger** (BILL-010/018, BR-001/002):
  - Every money change happens in one transaction: read the wallet, append ledger entries with consecutive sequence numbers, then do a version-matched wallet update.
  - A unique idempotency key on each ledger entry.
  - The ledger is insert-only, enforced at query level and on documents.
  - Low-balance alert once per threshold crossing (BILL-017).
- **Pricing versions** (BILL-022/025, D-006):
  - Platform admins create pricing versions. They need MFA, and also re-authentication to verify a version.
  - Resolution order is organization, then plan, then global.
  - A version is immutable once verified.
  - Below-cost rows need a recorded reason.
  - Non-synthetic versions need an official https source.
  - Development uses clearly labelled **synthetic** prices. No real Meta prices are in code.
- **Payments** (`@spectra/payments`, BILL-003/011/012/027):
  - Razorpay signature checks (verified facts P2, P3).
  - Webhook parsing.
  - A REST adapter that accepts test keys only.
  - A mock provider whose events go through the real signed webhook path.
  - Credit happens on the first of: signed webhook, API check (result-page polling or checkout hint), or the sweeper. Amount, currency and order must match, credit happens once per order, and nothing is credited unless captured with nothing refunded.
  - A capture arriving after the order expired still credits.
  - Extra payments, mismatches and unknown orders open reconciliation cases.
- **Subscriptions** (BILL-002/003/004, SM-004, ADR-009):
  - Paid with per-period orders, separate from the wallet.
  - Reminders 7, 3 and 1 days before the period ends.
  - past_due at period end, then suspended after a 7-day grace period.
  - The owner can cancel (re-auth). Cancellation ends sending through `reservationsBlocked` (BILL-028).
- **Refunds and disputes** (BILL-019/021, SM-009):
  - A tenant requests a refund (re-auth), and a platform admin decides (service only; UI in 5i).
  - The amount is held, then debited on the provider's refund event, or released if the refund fails.
  - Refunds made outside the platform and disputes (holds, chargebacks, reversals) are handled from provider events.
- **Single-send reservations** (BILL-013/014/016/029, SM-003):
  - Reserve, release, settle at the provider-reported category (BR-025), unknown-outcome window, late settlement, reversal, deadlines.
  - These are the primitives that campaigns (5f) and the inbox (5g) will use.
- **Reconciliation** (BILL-024):
  - Daily per-wallet check of I1–I6 from one snapshot.
  - Captured payments that were never credited are flagged.
  - Mismatches open cases.
- **Recurring jobs**, scheduled through the outbox: payment sweeper (5 min), renewals and line deadlines (hourly), reconciliation (daily).
- **Screens**, gated by role (UX 5.9):
  - Wallet: balances, alert threshold, recent activity, message prices.
  - Recharge: GST shown separately, simulated checkout in test mode, never shows success before the credit is confirmed.
  - Ledger: filters and CSV export.
  - Payments: non-tax receipts and refund requests.
  - Subscription.
  - Payment webhook endpoint `/api/webhooks/razorpay`.

## Verification (executed 03-12-2026)
| Check | Result |
|---|---|
| `pnpm verify` | PASS: 222 tests (core 95, billing-math 47, web 21, auth 12, payments 9, config 9, whatsapp 8, worker 7, database 5, shared-types 5, logger 4) |
| Playwright E2E (production build + worker; desktop and 360 px; axe) | 34 passed, 6 skipped by design (desktop-only or mobile-only journeys). New tests cover the payment webhook checks, recharge via webhook and delayed confirmation, ledger and CSV, receipt, refund request with re-auth, subscription payment, and the 360 px billing pages |
| Concurrency | 50 parallel reservations against funds for exactly 25: 25 succeed, the rest get `INSUFFICIENT_FUNDS`, available ends at 0, invariants hold. Parallel and replayed payment triggers credit once |
| `pnpm audit --audit-level high` | No known vulnerabilities |
| Independent security review | Executed: 1 Medium, 7 Low, 1 Info |
| Independent billing-integrity review | Executed: 1 High, 2 Medium, 12 Low |
| Review fixes | All addressed or explicitly deferred; see `docs/reviews/PHASE5E_REVIEWS.md` |
| Razorpay test API, Atlas, Upstash, CI | NOT EXECUTED (no test keys, credentials or remote) |
| Real payments | NOT EXECUTED by design |

## Decisions needed (proposed defaults)
1. **GST rate.** Proposed: keep 18% as a configurable PLACEHOLDER, shown as "provisional — pending tax review" (BR-023). NEEDS LEGAL REVIEW before real payments.
2. **R1 plan.** Proposed: ₹1,999 per month, GST-exclusive, created from configuration and marked provisional. Only the contact quota (10,000) is set; user and number quotas stay PLACEHOLDER until you confirm them. CONFIRM WITH CLIENT.
3. **Refund of payments that never reached the wallet** (extra or mismatched payments, payments for a cancelled subscription). Proposed: these stay reconciliation cases, refunded by a platform admin from the 5i console without touching the wallet.
4. **Razorpay test mode.** Proposed: when you want to try real Razorpay Checkout in test mode, add `RAZORPAY_KEY_ID` (`rzp_test_…`), `RAZORPAY_KEY_SECRET` and `PAYMENTS_WEBHOOK_SECRET` to `.env.local`, plus a public URL for webhooks. A public tunnel needs your approval; until then, the sweeper and polling credit payments without webhooks.

## Known limits and deferrals
- No platform-admin console until 5i. Refund requests stay "waiting for review"; pricing versions and plans are managed by service code and a development seed (R28).
- Billing emails (low balance, reminders, credits) are logged only, until an email adapter exists (R29). In-app banners show the state.
- Campaign reservations (many lines), batched settlement and R-b (billable events vs settlements) arrive with campaigns in 5f. Sending is not built yet, so the send-blocking rules (BR-011) are enforced from 5f.
- Wallet and subscription are created on first use instead of in the organization-creation transaction (T1). The effect is the same and nothing can be spent before they exist.
- Adjustments (BILL-020), invoices (INV-*) and the organization-deletion flow (BILL-028 deletion part) are not built yet.
- Daily reconciliation scans each wallet's whole ledger; incremental checkpoints come when volume needs them.
- Razorpay field-level shapes, refund idempotency and auto-refund statuses are [VERIFY] (R27).
- The Razorpay checkout script has no script-src CSP allow-list yet (5e-S09); it is added with the nonce CSP.

## Proposed next increment
**5f — Campaigns** (per D-042):
- Audience snapshot.
- Launch lock with a full reservation (no partial launch).
- Dispatch through the mock WhatsApp provider with send-eligibility rules (BR-028).
- Outbound status webhooks with batched settlement.
- Pause on template category change (TPL-008).
- Completion and release.

BullMQ fan-out needs `REDIS_URL` (D-047); without it, campaigns run on the MongoDB-polling outbox at lower throughput.

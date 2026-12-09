# Phase 6d Review Record

| Field | Value |
|---|---|
| Increment | 6d: Razorpay **test mode** (D-076, D-077): refund idempotency, refund sweeper for no-tunnel completion, nonce CSP with Razorpay hosts, key check and opt-in test-mode suite, real test-mode session, read-only reconciliation tool |
| Reviewers | Independent `security-reviewer` and `billing-integrity-reviewer`, run in the background, read-only |
| Date | 05-12-2026 |
| Scope | `git diff 00bcf93` (commit 1caabca plus the uncommitted close-out changes) and the payment code it depends on |
| Result | **No Critical or High findings.** Four Medium: three fixed with regression tests, one partly fixed (6d-B03: re-checks stop and the hold is safe; the admin resolution path is risk R51). Eight Low: five fixed, three accepted as risks R52/R53 |

The security reviewer ran the payments (10 passed, 4 skipped), CSP (4 passed) and script-guard (2 passed) tests. The billing reviewer ran the core billing suite (28 passed) and the payments suite. Neither called Razorpay or Atlas. After the fixes, the full suites ran locally and against Atlas (see `project-management/PHASE6D_REPORT.md`).

The billing reviewer asked why the failed and abandoned orders showed `created` in the session evidence. Answer: the snapshot was taken before the next 5-minute sweep. A later read-only run showed the failed order `expired` (Razorpay `attempted`) with its payment recorded `failed`, and the abandoned orders `expired`, as the code intends.

## Billing-integrity review (6d-B01…B08)

| ID | Sev | Finding | Outcome | Regression test |
|---|---|---|---|---|
| 6d-B01 | Medium | A payment first recorded `failed` and later captured (late authorization) credited the wallet but stayed `failed`, so it could never be refunded and showed as failed | **Fixed.** `failed → authorized/captured` is allowed with the same conditional update (sets `capturedAt`) | `billing.integration.test.ts` "6d-B01: a payment first reported failed and later captured credits once and is refundable" (fails without the fix) |
| 6d-B02 | Medium | A dispute opened while a refund was in flight saved `refund_pending` as the state to return to. If the refund then failed and the dispute was won, the payment stayed `refund_pending` for good: no further refunds | **Fixed.** When a refund fails during a dispute, the saved state becomes `captured` (or `partially_refunded`), version-checked in the same transaction | "6d-B02: a refund that fails during a dispute leaves the payment refundable once the dispute is won" (fails without the fix) |
| 6d-B03 | Medium | A refund that Razorpay processed for a different amount opened a case but stayed `submitted`. The sweeper re-checked it every 5 minutes forever and counted it as finished; the hold stayed with no admin path to move it | **Partly fixed.** The refund is flagged `needsReview`; the sweeper skips it and counts only processed/failed. The hold stays (safe; nothing is debited on a disputed amount). **Open:** an audited admin decision to debit or release the hold, recorded as **R51** | "6d-B03/B07: a provider amount mismatch stops re-checks and keeps the hold…" (fails without the fix) |
| 6d-B04 | Low | Refunds without a provider refund ID after the submit job dead-letters, and refunds `pending` at Razorpay for days, are never escalated | **Accepted, R52.** Runbook PAYMENT_RECONCILIATION.md §3 gives the manual check (match Razorpay's `receipt` to our refund ID before replaying). Adopt-by-receipt and an age-based case before production | — |
| 6d-B05 | Low | One unparseable item in an order's payment list fails the whole order check | **Accepted, R53.** Production webhooks credit independently; per-item parsing before production | — |
| 6d-B06 | Low | A handler error inside the refund sweeper stopped the rest of the batch | **Fixed.** Each refund is checked in its own try/catch | Inspection; existing sweeper tests |
| 6d-B07 | Low | The sweepers did not filter by provider: after switching to `mock`, Razorpay orders were marked expired and Razorpay refunds polled against the mock | **Fixed.** Both sweeps only take records of the configured provider | "6d-B03/B07…" (a sweeper with another provider checks 0 orders and 0 refunds) |
| 6d-B08 | Low | Razorpay does not expire orders (PROVIDER_FACTS P7), but our checks stop after 7 days; without a webhook a day-8 capture is never credited | **Accepted, R53.** Daily provider-side reconciliation of captured payments before production | — |

## Security review (6d-S01…S04)

| ID | Sev | Finding | Outcome | Regression test |
|---|---|---|---|---|
| 6d-S01 | Medium | `razorpay-test` was accepted with `APP_ENV=production`: free test-card payments could fund real, billable WhatsApp sends | **Fixed.** Configuration refuses `razorpay-test` in production. Outside production, `meta-cloud` already requires the recipient allowlist (D-069) | `env.test.ts` "razorpay providers need keys…" (production refused; staging + meta-cloud needs the allowlist) |
| 6d-S02 | Low | The reconciliation tool printed raw error text (could include hostnames), treated an unset `APP_ENV` as development without checking `NODE_ENV`, and accepted any non-test database name | **Fixed.** Errors pass through `redactUris`; `NODE_ENV=production` is refused; only `spectra-…`/`spectra_…` databases without prod/stag/live in the name are accepted; an order without a provider ID no longer aborts the report | `verify-6d-session.test.ts` (non-GET refused; production, staging, live key, missing URI, `NODE_ENV=production` and database names) |
| 6d-S03 | Low | Refunds finished by the sweeper were recorded as `openedBy: webhook`, and the refund audit rows had no trigger | **Fixed.** `handleRefundEvent` takes `via` (`webhook`/`sweeper`/`submit`); cases and `billing.refund_processed`/`refund_failed` audits record it | "6d: with no webhook… the refund sweeper finishes refunds…" (audit `diff.via = sweeper`) |
| 6d-S04 | Low | "Test mode" was hard-coded under the Razorpay pay button; with live keys it would mislead customers | **Fixed.** The checkout config carries `testMode`; the label shows only in test mode | `payments.test.ts` checkout config; test-mode suite |

Hardening notes, also applied: the refund sweeper checks that Razorpay's answer is about the same refund and payment before using it. The reconciliation runbook the tool refers to now exists.

## Found during the close-out (not from the reviewers)

| ID | Sev | Finding | Outcome |
|---|---|---|---|
| 6d-C01 | Low (existed before 6d) | `admin:grant --revoke` crashed after revoking: an operator filter was not wrapped in `trusted()`, so open support grants were not revoked and no `admin.revoked` platform audit row was written | **Fixed** (`trusted()` filter). To leave a truthful audit trail for the synthetic admin, the fixed command re-granted and then revoked the rights (both audited). Verified by a real run against the development database |
| 6d-C02 | Low | The billing banner said "payments are simulated" while Razorpay test mode was connected | **Fixed.** "Test mode: no real money is charged." |

## Checked and sound (both reviewers)

- **Live keys refused everywhere:** configuration, adapter constructor, key check, test-mode suite and reconciliation tool.
- **Checkout signature:** HMAC-SHA256 of the stored order ID and the payment ID, constant-time compare, order bound to the session's tenant, then a server-side fetch of the payment (order, amount and currency must match).
- **Webhooks:** raw-body HMAC before parsing, event-ID format check, de-duplication by event ID and by body hash, tenant mapping only from our own records.
- **One credit per order:** conditional order transition, ledger key `recharge:{orderId}` and a unique provider payment ID; concurrency test TEST-004 passes on Atlas.
- **Refunds:** separate ledger keys for hold, debit and release; conditional status transitions inside one transaction. A sweeper and a webhook racing on one refund move money once. `X-Refund-Idempotency` carries our refund ID (verified at Razorpay).
- **Tenant isolation:** sweepers use explicit cross-tenant reasons and re-bind every record to its organization. Another tenant's order returns 404.
- **Audit:** refund requests and decisions are re-authenticated and audited (tenant and platform logs, same transaction). 6d adds no new wallet-adjustment path.
- **Credentials:** no key values in tracked files; `.env.local` git-ignored; the adapter never logs; scripts print PASS/FAIL, IDs and amounts only.
- **CSP:** a fresh 122-bit nonce per request, `strict-dynamic`, no `unsafe-inline` scripts, Razorpay hosts only when Razorpay is configured.
- **Money:** bigint paise throughout; `Number()` only at the Razorpay JSON boundary, within range checks.

---

# Phase 6d follow-up reviews (08-12-2026, D-078)

Two independent read-only reviews of the remediation: billing integrity and security / tenant isolation. Neither found a cross-tenant leak or a double-credit path. All **mandatory** findings are fixed and covered by a test; the advisory items are listed with their outcome.

## Mandatory findings

| ID | Sev | Finding | Outcome | Regression test |
|---|---|---|---|---|
| FU-B01 | High (narrow) | A dead refund-submit job could be replayed while a "never sent" release was approved: the provider refund would be created while the hold was returned | **Fixed.** The approval transaction refuses a live job and closes a dead one, so it cannot be replayed; if a provider refund appears after a release anyway, `submitRefund` opens a `refund_paid_after_release` case | "a dead submit job cannot be replayed…", "a refund the provider created during a release is reported" |
| FU-B02 | Medium | Escalation reached while a refund was only `requested` suppressed all escalation after approval | **Fixed.** Approval clears the level and the old case priority; the monitor skips refunds approved less than the threshold ago in its query | "escalation reached while only requested restarts after approval" |
| FU-B03 / FU-S-A1 | Medium | The effect applied at approval was recomputed, so it could differ from what both administrators saw | **Fixed.** The approval transaction compares the recomputed amounts with the approved ones and refuses on any difference | "an approval applies only the amounts both administrators saw" |
| FU-S01 | Medium | The held-funds view showed campaign names and refund items to roles without `campaigns.view` / `wallet.view_ledger` | **Fixed.** Totals stay under `wallet.view_balance`; names, IDs and individual refunds follow the matrix, other roles see one unlabelled total per kind | "held funds show names and refunds only to roles that may see that data" |
| FU-S02 | Medium | The second administrator could not see the case, message or amount of a charge request | **Fixed.** The request stores and shows case, message and amount, and approval re-checks them; evidence dated before the message, or in the future in any time zone, is refused | "the charge request shows the case, message and amount…" |

## Advisory findings

| Item | Outcome |
|---|---|
| Old high-priority cases dropping off the case list (both reviews) | **Fixed.** Prioritised cases are fetched separately |
| Escalation loop: one failing refund blocked the rest; skipped rows starved others | **Fixed.** Per-refund isolation; the approval-age rule moved into the query |
| Adoption sweep starvation and double claim | **Fixed.** Ordered and claimed on `nextCheckAt` |
| Evidence date barely validated; IST "today" rejected | **Fixed** (see FU-S02) |
| Flag-versus-processed race for a refund under review; disputes in mismatch maths; refunds with several provider matches have no automatic path; provider list reads one page; order-check case never reopens; internal admin detail in the tenant audit log; billing-contact changes not audited; `flagRefundMismatch` not in the audit log; held-funds list caps (200 messages, 100 refunds) | **Open, low.** Rare or already guarded by the case and the two-person step; recorded for the next billing hardening pass |

# Phase 6d Completion Report: Razorpay test mode

| Field | Value |
|---|---|
| Authorized | D-076 (6d start, 04-12-2026); test-mode session and close-out D-077 (05-12-2026) |
| Status | **Complete. Awaiting owner approval before Phase 6e** |
| Money | Razorpay **test mode only**. No real payment, no live key, no paid service. No public tunnel, no live WhatsApp message, no email sent. Nothing pushed to a remote |

## 1. What was built

| Area | Result |
|---|---|
| Refund idempotency | Every refund sends our refund ID as `X-Refund-Idempotency`; HTTP 409 (in progress) is retried; `speed: normal`. Verified at Razorpay: the refund carried our ID |
| Completion without webhooks | No tunnel (P6-3), so webhooks cannot arrive. Payments: the existing order sweeper (every 5 min). Refunds: a new refund sweeper reads Razorpay's refund record and feeds it through the same handler as a verified webhook, so money moves once whichever comes first |
| Page security policy (5e-S09) | A fresh nonce per request; scripts only from our pages and what they load (`strict-dynamic`); Razorpay frame, connect and image hosts allowed only when Razorpay is configured |
| Checks and tools | `check:razorpay` (refuses live keys; one read-only call; PASS/FAIL only); opt-in `pnpm test:razorpay` against the real test API; read-only reconciliation tool `reconcile:razorpay`; runbooks `RAZORPAY_TEST_MODE.md` and `PAYMENT_RECONCILIATION.md` |
| Review fixes | Late-captured payments become refundable (B01); a refund failing during a dispute no longer blocks later refunds (B02); amount-mismatch refunds stop being re-polled and stay safely held (B03, partly); sweepers only touch their own provider's records (B07); per-refund error isolation (B06); `razorpay-test` refused in production (S01); sweeper-finished refunds recorded as `via: sweeper` (S03); "Test mode" label only in test mode (S04); `admin:grant --revoke` crash fixed (C01) |

## 2. Real Razorpay test-mode verification (05-12-2026)

Driven by Claude in a headless browser against the local app, at the owner's request, with two synthetic accounts. Every result below was read back from Razorpay's API with the read-only reconciliation tool.

| Scenario | Razorpay's record | Our records | Result |
|---|---|---|---|
| Recharge ₹500 (₹590 with 18% provisional GST), test card, **Success** on the demo bank page | order `paid`, payment `captured` ₹590 | order `credited`; one RECHARGE_CREDIT ₹500 | PASS |
| Second payment, **Failure** on the demo bank page | order `attempted`, payment `failed` | payment recorded `failed`; no credit; order `expired` after 30 min | PASS |
| **Delayed payment:** an order our app had already expired, paid directly at Razorpay; no browser confirmation and no webhook reach our app | order `paid` | credited **once** by the order sweeper about a minute later | PASS |
| Abandoned orders (3) | still `created`, unpaid (Razorpay documents no expiry) | `expired`, no payment, no credit | PASS (stay creditable for 7 days if paid) |
| Refund: owner requests ₹100 (password + 2FA), platform admin approves (password + 2FA) | refund `processed` ₹118, `receipt` = our refund ID | ₹100 held, then debited by the **refund sweeper** about 7 minutes after approval; payment `partially_refunded` ₹118 | PASS |
| Page security policy during checkout | — | no CSP violations in 5 checkout sessions | PASS |
| Adapter suite `pnpm test:razorpay` | — | 4 passed (₹1 order created and read back; unknown payment refused; wrong secret refused) | PASS |
| Key check `check:razorpay` | — | test key, provider, webhook secret, authenticated read | PASS |

**Final reconciliation:** wallet available ₹900 (two ₹500 credits − ₹100 refund), nothing held. Two credits for two paid orders. All six orders and the refund match Razorpay. Details per order: `docs/runbooks/PAYMENT_RECONCILIATION.md` §4. No financial record was edited by hand.

**Not verified against real Razorpay:**
- webhook delivery (needs a public URL, P6-3);
- disputes and subscriptions in test mode;
- UPI ID payments: the 2026 checkout offers UPI as a QR code only (PROVIDER_FACTS P10);
- live mode (approval-gated).

## 3. Test results (final code)

### 3.1 Local: `pnpm verify` (format, lint, types, dependency rules, secret scan, tests, build): PASS

| Package | Passed | Skipped | Kind |
|---|---|---|---|
| core | 178 | 0 | Real MongoDB (in-memory replica set); providers mocked. Includes concurrency (TEST-004), tenant isolation, security and all 6d regression tests |
| billing-math | 47 | 0 | Unit and property tests |
| whatsapp | 29 | 0 | Mocked HTTP |
| web | 23 | 0 | Unit (security headers, CSP) |
| auth | 14 | 0 | In-memory replica set |
| database | 13 | 0 | Unit and replica set |
| config | 12 | 0 | Unit (includes 6d-S01) |
| payments | 10 | 4 | Fake fetch; the 4 skipped are the real test-mode suite, run separately |
| email, media | 7 each | 0 | Mocked |
| worker | 6 | 0 | Unit (includes reconciliation-tool guards) |
| shared-types | 5 | 0 | Unit |
| logger | 4 | 0 | Unit |
| **Total** | **355** | **4** | 0 failed |

### 3.2 Against the real Atlas cluster (`pnpm test:atlas`)

| Suite | Passed | Failed | Skipped | Duration |
|---|---|---|---|---|
| `@spectra/database` (transactions, connection guard) | 13 | 0 | 0 | 17 s |
| `@spectra/core` (billing incl. all 6d regression tests, wallet concurrency, payments, refunds, disputes, campaigns, inbox, admin, tenant isolation, security, job queue, shared limits) | 177 | 0 | 1 | 1,017 s |
| `@spectra/auth` | 14 | 0 | 0 | 27 s |
| **Total** | **204** | **0** | **1** | about 18 min |

**Skipped (not executed on Atlas):** the database-outage test. We never take the shared cluster down on purpose. It passes on the in-memory replica set.

### 3.3 Other checks

| Check | Result |
|---|---|
| Browser tests (Playwright, local, mocked providers) | 48 passed, 18 skipped (the usual desktop-only flows at 360 px) |
| Real Razorpay test-mode suite | 4 passed (section 2) |
| `pnpm audit` | 1 **low** advisory (`minimatch`, lint tooling only). The patched release is 5 days old, inside the project's 7-day `minimumReleaseAge` safeguard, which was not bypassed. Accepted until 07-12-2026 (R54) |
| Traceability | 284 requirements, 0 errors |

### 3.4 What is real, what is mocked, what was not executed

| Real | Mocked | Not executed |
|---|---|---|
| Razorpay test API (orders, payments, refunds, checkout, demo bank page) | Payments in unit, integration and browser tests (mock Razorpay through the real signed path) | Razorpay webhooks, disputes, subscriptions, live mode |
| MongoDB Atlas (development and test databases) | WhatsApp, email, media | Outage test on Atlas (never on the shared cluster); load test; CI (no remote) |

## 4. Reviews

Independent security and billing-integrity reviews: `docs/reviews/PHASE6D_REVIEWS.md`.

| Severity | Count | Outcome |
|---|---|---|
| Critical | 0 | — |
| High | 0 | — |
| Medium | 4 | 6d-B01, B02, S01 fixed with tests. 6d-B03 partly fixed: re-polling stops and the hold is safe; the admin path to release or debit it is **R51** |
| Low | 8 + 2 found during close-out | Fixed: B06, B07, S02, S03, S04, C01, C02. Accepted as risks: B04 (R52), B05 and B08 (R53) |

## 5. Synthetic account cleanup

| Step | Result |
|---|---|
| Organizations "Demo Retail (synthetic)" and "Platform Ops (synthetic)" | **Suspended** in the admin console, with reason (tenant and platform audit logs) |
| Platform-admin rights of `demo.admin.mxa16469@example.test` | **Revoked** with `admin:grant --revoke`. The first attempt revoked the rights but crashed before writing its audit row (6d-C01); after the fix, a re-grant and revoke wrote both audit rows |
| Sign-in for both users | Passwords, two-factor secrets, sessions (13) and session states removed. **Verified:** both are refused at sign-in ("Email or password is incorrect."); `/admin` redirects to sign-in |
| Kept | User records, organizations, wallet, ledger, payments, refunds, cases, audit logs (financial and audit history) |
| Temporary files | Sign-in detail files overwritten and deleted; one-off cleanup and usage scripts deleted (never committed) |
| Not touched | Any other organization, user or record |

## 6. Infrastructure

| Item | Result |
|---|---|
| Local app and worker | Stopped; no listening ports, no leftover processes |
| Job queue | 150 jobs, all `done`; none pending or leased |
| MongoDB Atlas (free) | Development database: 61 collections, 211 documents, about 1 MB storage + 2.7 MB indexes. Test database: about 0.2 MB. Limit 512 MB |
| Redis / Upstash | Not configured anywhere (D-074): zero Redis commands; the Upstash database was not touched |
| Public exposure | None (local only, no tunnel) |
| Cost | ₹0 |

## 7. Remaining risks and limitations

- **R51 (Medium):** a refund whose provider amount differs stays held until a code-level admin decision path exists.
- **R52 (Medium):** refunds stuck before Razorpay assigned an ID, or pending at Razorpay for days, are not escalated automatically. Manual check in the runbook.
- **R53 (Medium):** one malformed payment item blocks an order check. Orders older than 7 days are not checked although Razorpay keeps them payable. Webhooks and a daily provider-side reconciliation are needed before production.
- **R54 (Low):** `minimatch` advisory in lint tooling; re-audit after 07-12-2026.
- **R27, partly closed:** test mode verified. Webhooks, disputes, subscriptions and live mode remain unverified.
- **Credential incidents during the session (handled):**
  - the test keys were saved twice into the tracked `.env.example`, removed before any commit;
  - the first test key appeared in the conversation and was regenerated by the owner;
  - Razorpay's checkout session token appeared once in a tool output (short-lived, test mode).
- **Carried over:** R47 (capacity without Redis), R48 (broad dev database user), R49 (production index migration), R50 (held funds for escalated sends).

## 8. Decisions needed from you

1. **Approve Phase 6d** and authorize Phase 6e.
2. **R51:** add the admin "resolve refund mismatch" decision now, or before production?
3. Still open from 6c: a second approver or ticket reference for "charge" decisions (6c-S09); customer notice for held funds [CONFIRM WITH CLIENT].

## 9. Records updated

- Decisions: `PHASE6_DECISIONS.md` D-077.
- Provider facts P7–P12.
- Risks: R27 updated; R51–R54 added.
- Runbooks: `RAZORPAY_TEST_MODE.md` (updated), `PAYMENT_RECONCILIATION.md` (new).
- Reviews: `docs/reviews/PHASE6D_REVIEWS.md`.
- State: `PROJECT_STATE.md`.
- Traceability regenerated (0 errors).

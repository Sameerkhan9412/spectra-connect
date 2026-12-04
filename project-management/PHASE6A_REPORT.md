# Phase 6a Checkpoint Report

| Field | Value |
|---|---|
| Increment | 6a: offline foundations (no accounts, no external calls) |
| Authorized by | Phase 6 plan approval with restrictions (D-053…D-063) |
| Commits | `f2cb989` (implementation); the review-fix and documentation commit follows it |
| Date | 03-12-2026 |
| Status | **Complete. Awaiting approval before 6b** |

## 1. What was built

| Area | What it does | Requirements and decisions |
|---|---|---|
| Notifications and email adapter | **Notification centre:** a bell with an unread count, a list, open-to-read and mark-all-read. Notices for billing, campaigns and owners go to the roles that can act on them, in the app and by email, once per event. **Email:** an `@spectra/email` package with a transport interface, a **dev sink** (files only) and a mock sender for tests. **Security emails:** two-factor turned on or off, backup codes regenerated. **Token links:** emails carrying a link token (verification, reset, invite) are queued encrypted if a direct send fails, and dropped once the link expires | NOTIF-001/002, D-060 |
| Owner two-factor recovery | Admin console page plus a banner on the owner's Account security page. Requires two identity checks, one of them strong, plus a ticket, a reason and an evidence reference. A second administrator approves, then the reset waits 24 h (configurable; at least 24 h outside dev), during which the owner can cancel with re-auth. The reset removes the secret and backup codes, signs out every session, voids reset links and forces re-enrolment. Rate limits and abuse audit apply. Administrators never see passwords, secrets or codes. **Runbook:** `docs/runbooks/MFA_RECOVERY.md`, with the emergency procedure in its own section | AUTH-012, D-059 |
| Adjustment expiry | Pending wallet adjustments expire after 7 days (configurable, UTC) through an idempotent job every 10 minutes. Records and audit are kept; expired requests can never be approved; admins are emailed | BILL-020, ADMIN-006, D-058 |
| Pricing drafts in the console | Rate lines are entered in the admin console as a draft, which another step verifies. Times are in UTC. Markup is validated, nothing is hardcoded, and synthetic prices are refused in production | ADMIN-004, BILL-022 |
| Streamed CSV export | Rows stream in batches of 500 (at most 100,000) instead of loading the whole campaign into memory. Tenant context is held for every batch | REP-*, NFR |
| Configuration guards | Staging refuses the simulated scanner (production already did). The recovery delay must be at least 24 h outside dev | D-057, D-061 |
| Research (no accounts) | Email provider shortlist and malware-scanner evaluation in `docs/architecture/PHASE6A_EVALUATIONS.md` | ADR-007, ADR-008, D-057 |

## 2. Test results (actual runs, 03-12-2026)

**All results below are mocked or local.** No real email, WhatsApp, payment, media or scanning service was called. Nothing in 6a verifies a real integration (D-062).

| Check | Result |
|---|---|
| `pnpm verify`: format, lint, typecheck, dependency rules, secret scan, unit and integration tests, build | **PASS.** 291 tests: core 147, billing-math 47, web 21, auth 14, config 10, payments 9, whatsapp 8, media 7, worker 7, email 7, database 5, shared-types 5, logger 4 |
| Playwright E2E (desktop and 360 px, axe accessibility checks) | **PASS: 46 passed, 18 skipped**, on two consecutive full runs. The skips are journeys that run once, on desktop only. Before the fixes, the two new 6a journeys failed, which exposed 6a-E01 and 6a-E02 (see the review record) |
| `pnpm audit` | **No known vulnerabilities** |
| Traceability | `gen_traceability.py`: 283 requirements, 59 stories, **0 errors** |
| Independent reviews | Security: 10 findings. Billing integrity: 8 findings. None Critical or High (`docs/reviews/PHASE6A_REVIEWS.md`) |

**New tests in 6a:**
- notifications (3): audience, isolation, retries and dead-lettering;
- adjustment expiry (4): expiry, the approve-and-expire race, the in-transaction guard, old records;
- recovery (5): validation, the full flow, cancel, limits, the claim race, inactive approvers, uniform errors;
- identity store (2), email (7), configuration (1);
- 2 E2E journeys.

## 3. Review outcome

- **Fixed with regression tests:** 6a-S01 (Medium: race between cancel and apply), S02–S05, B01 (Medium: false "expired" on old records), B02, B03.
- **Fixed by inspection or existing tests:** S06–S10, B04, B06, B08, E01, E02.
- **Partly fixed:** B05. The verification audit now records past start dates; customer notice of price changes is a policy question for you.
- **Deferred:** B07 (idempotent email delivery), to the 6f provider adapter.
- **Accepted:** the per-admin daily request limit is not atomic (S04 part b). The bound stays small because of re-auth, the second approval and the audit trail.

## 4. Remaining risks

**New or changed:**
- **R35:** recovery depends on staff following the procedure (NEEDS LEGAL REVIEW, CONFIRM WITH CLIENT).
- **R36:** 6a results are mock-only.
- **R37:** old pending adjustments get their deadline lazily.
- **R29:** reduced, since the in-app centre now exists; emails go to the sink until 6f.
- **R28:** closed.

**Still open from before:**
- B2 / PG-1: partner billing eligibility.
- Legal and tax review.
- R26/R27/R31/R32: provider facts not yet verified against live sandboxes.

## 5. Your input needed (CONFIRM WITH CLIENT)

1. **Recovery runbook:**
   - who owns it;
   - evidence retention;
   - the identity-check standards;
   - the limits (3 per admin per day, 5 unmatched lookups, 30-day per-person window).
2. **Customer notice before price changes** (B05).
3. **Email (for 6f, not now):**
   - provider (recommended: Resend free for dev and staging; SES or Resend Pro for production);
   - a domain with DNS access;
   - the sender address.

## 6. Next step

Phase 6b, the real WhatsApp Cloud API adapter with **mocked** integration tests only. It needs no account, makes no live calls and uses no tunnel (P6-2, P6-3).

**Not started: waiting for your approval.**

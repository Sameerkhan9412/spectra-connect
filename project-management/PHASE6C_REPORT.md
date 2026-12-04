# Phase 6c Completion Report: MongoDB Atlas as the real database (no Redis)

| Field | Value |
|---|---|
| Authorized | D-071 (04-12-2026), re-scoped by D-074 (no Redis anywhere) and D-075 (owner's own connection string) |
| Also delivered | D-070 follow-ups: uncertain-send escalation (CR-009) and the media checksum record |
| Status | **Complete. Awaiting owner approval before Phase 6d** |
| Data | Synthetic only. No live WhatsApp message, payment or email was sent. Nothing was pushed to a remote |

## 1. What was built

| Area | Result |
|---|---|
| Real database | MongoDB Atlas M0 (free), Google Cloud Mumbai, MongoDB 8.0.39, replica set, TLS. Development uses `spectra-saas`; tests always run in `spectra_test` (substituted and enforced by the harness) |
| Connection safety | Every connection (web, worker, scripts, tests) refuses switched-off certificate checks, repeated options and non-TLS cloud servers. Credentials with unencoded special characters are refused, so part of a password can never be printed. App configuration refuses a `spectra_test` database outside tests |
| Pool and timeouts | 10 connections per process; server selection, connect and pool waits 10 s; socket 45 s; idle connections closed after 60 s; driver retries one transient read or write |
| No Redis (ADR-015) | BullMQ, ioredis and all Redis settings removed. The MongoDB outbox is the job queue (leases, heartbeat, exponential backoff up to 5 min, dead letter and replay, duplicate prevention, delayed jobs, crash and restart recovery). Shared limits live in MongoDB with TTL expiry: heavy campaign actions (10 per user per minute), exports (10 per user per minute and 10 per organization per hour), realtime streams (3 per user), and per-number WhatsApp send pacing across all workers. Realtime streams poll MongoDB |
| Uncertain sends (D-070, CR-009) | When the 72-hour window ends with no Meta status, funds stay held and a case opens. An administrator decides **release** or **charge** on evidence, with re-authentication, a reason of at least 10 characters and an audit record, all in one transaction. A late Meta status still settles or releases the line and closes the case automatically. Sends that were attempted but never answered are treated the same way. Runbook: `docs/runbooks/UNCERTAIN_SENDS.md`. Admin console: Cases → Release / Charge |
| Media without a checksum (D-070) | Each inbound file records whether Meta's checksum was verified or absent. Quarantine and scanning apply either way; a missing checksum is never treated as proof of integrity |

## 2. Test results

### 2.1 Against the real Atlas cluster (`pnpm test:atlas`, final code, 04-12-2026)

| Suite | Passed | Failed | Skipped | Duration |
|---|---|---|---|---|
| `@spectra/database` (transactions, connection guard) | 13 | 0 | 0 | 17 s |
| `@spectra/core` (billing, wallet, payments, campaigns, inbox, admin, media, contacts, WhatsApp, security, job queue, shared limits) | 173 | 0 | 1 | 969 s |
| `@spectra/auth` (Better Auth, identity) | 14 | 0 | 0 | 24 s |
| **Total** | **200** | **0** | **1** | about 17 min |

**Skipped (not executed on Atlas):** the database-outage test. We never take the shared cluster down on purpose. It passes on the in-memory replica set, which is actually stopped and restarted.

These ran on the real cluster:
- wallet and ledger transactions under concurrency;
- payment idempotency;
- campaign reservations and settlements;
- the uncertain-send escalation and the admin decisions;
- unique constraints and schema validation;
- tenant isolation;
- audit persistence;
- the job queue (two workers, crash takeover, restart);
- the shared limits.

**Earlier Atlas runs:**
- Run 1, before the review fixes: core 152 of 153. The one failure was a test's own 120-second time cap, too short for cloud latency. Fixed with a longer cap in Atlas mode.
- Run 2: stopped by me partway through, because a test-harness change made it obsolete. Its results are not counted.

### 2.2 Local (`pnpm verify`: format, lint, types, dependency rules, secret scan, tests, build): PASS

| Package | Tests | Kind |
|---|---|---|
| core | 174 | Real MongoDB, in-memory replica set; providers mocked |
| billing-math | 47 | Unit |
| whatsapp | 29 | Mocked HTTP (Meta) |
| web | 21 | Unit |
| auth | 14 | In-memory replica set |
| database | 13 | Unit and in-memory replica set |
| config | 12 | Unit |
| payments | 9 | Mocked provider |
| email, media | 7 each | Mocked sink and scanner |
| shared-types | 5 | Unit |
| logger, worker | 4 each | Unit |
| **Total** | **346 passed, 0 failed** | |

- **E2E (Playwright, local, mocked providers):** 46 passed, 18 skipped. The skipped tests are the same desktop-only flows that are skipped at the 360 px mobile size in earlier phases.
- **`pnpm audit`:** no known vulnerabilities.
- **Traceability:** 284 requirements, 0 errors.

### 2.3 What is mocked and what is real

| Real | Mocked or simulated |
|---|---|
| MongoDB Atlas (cluster, TLS, transactions, indexes, validation) | WhatsApp (mock adapter; the Meta adapter is tested with mocked HTTP only) |
| MongoDB in-memory replica set for local runs | Payments (mock Razorpay), email (sink), media storage and scanner (mock) |

## 3. Resource use (Atlas M0 free tier)

| Measure | Value |
|---|---|
| Round-trip latency (20 pings) | min 22 ms, median 22 ms, p90 23 ms, max 25 ms |
| Test database after the run | 9 collections, about 0 KB data, 36 KB storage, 40 KB indexes. Each test file empties it at the start |
| Free-tier limits | 512 MB storage, about 100 operations/s, 500 connections. Our pool is at most 10 per process. No throttling or quota errors were seen |
| Cost | ₹0. No paid plan, no payment card, no AWS product |

## 4. Reviews

The independent security and billing-integrity reviews are in `docs/reviews/PHASE6C_REVIEWS.md`.

| Severity | Count | Outcome |
|---|---|---|
| Critical | 0 | — |
| High | 1 | Fixed |
| Medium | 6 | All fixed |
| Low | 10 | Seven fixed, one partly accepted (6c-F7), one recorded as risk R49 (6c-S07), one left for your decision (6c-S09, below) |

- **High (6c-F1):** an escalated case could be closed with a plain note, which would have left the funds held forever. Fixed.
- **Medium, all fixed:**
  - the admin "charge" decision is now recorded on the message;
  - a decision is refused while Meta's evidence is still being processed;
  - attempted-but-unanswered sends are escalated, not released;
  - a repeated connection option can no longer get around the TLS rule;
  - every app connection is now checked, not only tests and scripts;
  - a malformed password can no longer leak into a message.
- **Low, recorded (6c-S07):** production creates no indexes automatically. This existed before 6c and affects every collection; it is now risk R49 and must be fixed before production.

All fixes have regression tests, apart from a few verified by inspection, as listed in the review record.

## 5. Defects and limitations

- **No index migration step for production (R49).** It must exist before production readiness.
- **Capacity without Redis (R47).** MongoDB carries the job queue, limits and realtime polling. Fine for development on M0; a load test is needed before production.
- **Shared broad database user (R48, D-075).** Accepted for development. Restricted per-database users are recommended before any shared, staging or production use.
- **Held funds for escalated sends (R50).** They stay held until an administrator decides. Weekly review is in the runbook. Customer wording is [NEEDS LEGAL REVIEW]; whether to notify customers is [CONFIRM WITH CLIENT].
- **72-hour window and Meta's billing evidence.** Provisional until live traffic (6g).
- **Missing media checksum.** Still accepted with quarantine and scanning, and now recorded. Fail-closed waits for 6g to confirm Meta's behaviour (R42).
- **Webhook IP limits stay per process,** by design (ADR-015).
- **Not executed:**
  - the outage test on Atlas;
  - a load test;
  - a race between an admin decision and the full webhook path on Atlas (covered by the transaction conflict; planned for 6g);
  - CI (no remote).

## 6. Decisions needed from you

1. **Approve Phase 6c** and authorize Phase 6d.
2. **6c-S09:** should a "charge" decision on an uncertain send also require a support ticket reference, or a second administrator? Today it needs MFA, re-authentication, a written evidence reason and an audit record, and is limited to the reserved price of one message.
3. **Customer notice for escalated sends:** should customers be told when an amount stays held pending review? [CONFIRM WITH CLIENT]

## 7. Records updated

- **Decisions:** `docs/decisions/PHASE6_DECISIONS.md`, D-070 to D-075 and CR-009.
- **Architecture:**
  - ADR-015 (new);
  - ADR-006 superseded;
  - ADR-005 and ADR-013 amended;
  - HLD and PHASE6_PLAN amended.
- **Requirements:** SRS (BILL-016, SM-002, SM-003); traceability regenerated.
- **Risks:**
  - R18 and R25 closed;
  - R30, R40 and R42 updated;
  - R49 and R50 added.
- **State and procedures:** `PROJECT_STATE.md`; the runbook `docs/runbooks/UNCERTAIN_SENDS.md`.

# Phase 6c Review Record

| Field | Value |
|---|---|
| Increment | 6c: MongoDB Atlas as the real database, no Redis (D-074), owner's connection string (D-075), uncertain-send escalation (D-070, CR-009), media checksum record |
| Reviewers | Independent `security-reviewer` and `billing-integrity-reviewer`, run in the background, read-only |
| Date | 04-12-2026 |
| Result | No Critical findings. One High (6c-F1) and six Medium findings, all fixed with regression tests. Of ten Low findings, one (6c-S07) is recorded as risk R49 because it predates 6c and affects every collection, and one (6c-S09) awaits the owner |

The reviewers read the uncommitted 6c diff. The security reviewer ran `target-guard.test.ts` (5 passed before the fixes). The billing reviewer ran no tests. After the fixes, the full suite ran in memory and against Atlas (see `project-management/PHASE6C_REPORT.md`).

## Billing-integrity review (6c-F1…F8)

| ID | Sev | Finding | Outcome | Regression test |
|---|---|---|---|---|
| 6c-F1 | High | An escalated case could be closed with a plain note. The line stayed held and escalated, so no sweep and no decision could reach it again: the funds would be held forever and the campaign never financially closed | **Fixed.** `updateCase` refuses to resolve an `unknown_outcome_escalated` case while its line is open (CONFLICT, asks for a release or charge decision). The admin page hides the general "Resolve" form for that kind | `admin.integration.test.ts` "the window ending never releases funds…" (note-close refused) |
| 6c-F2 | Medium | A "charge" decision left the message at `settlementState: none`, so a later failure webhook marked it "released" while the ledger showed a charge, and reports counted it as unsettled | **Fixed.** The decision sets the message to `settled` and `billable` in the same transaction (release sets `released` and `failed_unreconciled`). A "failed" status arriving for a message that was already charged opens a `failed_after_charge` case. Nothing is reversed automatically | Same test (message billing state checked for both decisions); campaign charge test |
| 6c-F3 | Medium | For campaign sends, a billable delivery sets the message to `pending` settlement before the line settles; an admin "release" in that gap would be followed by a late settlement | **Fixed.** A decision requires the message to be `unknown` with settlement `none`, otherwise CONFLICT. Escalation skips lines whose message already has a pending settlement | Decision tests; "simultaneous decisions on one case: exactly one applies" |
| 6c-F4 | Medium (existed before 6c) | A held line whose send had been attempted with no provider answer (a runner crash, or a send job that dead-lettered) was released when its delivery wait ended, which D-070 forbids | **Fixed.** Both expiry sweeps treat an attempted message (`queued` with an attempt time, or `unknown`) as uncertain: the message becomes `unknown`, the line `pending_reconciliation`, and it is escalated, not released. Crash recovery in the campaign runner now marks such sends `unknown` with the line awaiting reconciliation, matching lease recovery | `inbox.integration.test.ts` "5g-B05/B06…" (attempted line escalated, never-attempted line released) |
| 6c-F5 | Low | When a late Meta status closed an escalated line, its case stayed open | **Fixed.** The case is resolved in the same transaction with an automatic note. An admin decision resolves its own case and skips the automatic note | "a late provider status still settles an escalated line and closes its case" |
| 6c-F6 | Low | The campaign close check after a decision ran outside the transaction | **Fixed.** `campaign.check_close` is queued inside the decision transaction | Campaign decision tests (campaign reaches `financially_closed` after the queue drains) |
| 6c-F7 | Low | After waiting for the shared per-number pacing slot, a batch did not re-check pause or cancel, and long waits could outlast the dispatch lease | **Fixed.** After a pacing wait the campaign status is re-checked, and a batch stops once it has used half its lease; unsent rows return to pending. **Accepted:** the immediate re-run after an interrupted batch (no extra delay); the dispatch fence and the per-number pacing bound the rate | Existing campaign tests; inspection |
| 6c-F8 | Low (tests) | Missing tests: concurrent decisions, the campaign charge decision, note-close of an escalated case, late webhook closing the case | **Fixed.** All four added. Not added: a race between an admin decision and the full webhook path on Atlas (the transaction write conflict covers it; recorded for 6g) | As above |

## Security review (6c-S01…S09)

| ID | Sev | Finding | Outcome | Regression test |
|---|---|---|---|---|
| 6c-S01 | Medium | A repeated option (`TLSALLOWINVALIDCERTIFICATES=true&tlsAllowInvalidCertificates=false`) passed the guard, but the driver uses the first value, which switches off certificate checks | **Fixed.** Every option pair is checked, any option given twice is refused, `tls` and `ssl` together are refused, and `sslValidate` must be `true` if present | `target-guard.test.ts` "S01: a repeated option cannot hide an insecure setting" |
| 6c-S02 | Medium | The guard ran only in tests and the check scripts. The web app, worker and admin scripts accepted insecure or test-database URIs | **Fixed.** `createDbConnection` checks every URI (transport rules) before connecting. Configuration refuses an application `MONGODB_URI` that points at a `spectra_test` database unless `APP_ENV=test` | "S02: every connection is checked, locally too"; `env.test.ts` "6c-S02" |
| 6c-S03 | Medium (local console) | A password containing unencoded `@` or `/` could be parsed as part of the host or database name and printed | **Fixed.** Credentials end at the last `@` before the options. Unencoded `@ / ? # :` in a user name or password are refused with a fixed message. Database names and option names are echoed only when made of safe characters. Database substitution keeps percent-encoded credentials unchanged | "S03: unencoded characters in a password never leak…" |
| 6c-S04 | Low | The Atlas check's privilege probe wrote to and dropped `probe` in `<db>_privcheck`, which could exist | **Fixed.** Skipped when the roles already show cross-database rights. Otherwise a unique database and collection are used, checked to be absent first, and only that collection is removed | Inspection (check script) |
| 6c-S05 | Low | `SPECTRA_TEST_DB=atlas` with a parallel `pnpm test` would let packages empty each other's collections | **Fixed.** Atlas mode runs only through `pnpm test:atlas`, which sets a runner marker and runs packages one at a time | Inspection; `pnpm test:atlas` run |
| 6c-S06 | Low | A missing case reference became a new random ObjectId | **Fixed.** References are validated as 24-character hex; otherwise CONFLICT | Inspection |
| 6c-S07 | Low (matters before production) | Production creates no indexes, so TTL indexes for `rate_counters` and `stream_slots` (and every other index) would be missing | **Recorded as R49.** This predates 6c and needs an index migration step before production readiness | — |
| 6c-S08 | Low | Export limits stayed per process, and SEC-004's 10 per organization per hour was not enforced | **Fixed.** Exports are limited to 10 per user per minute and 10 per organization per hour through the shared MongoDB counters. Webhook IP limits stay in memory on purpose (a flood never turns into database writes); comments updated | Inspection; E2E |
| 6c-S09 | Low (policy) | A "charge" decision moves tenant money on one admin's decision with no ticket reference | **Open for the owner.** It is limited to the reserved snapshot price of one message, needs MFA, re-authentication, a 10-character evidence reason, and a platform audit record. Whether to also require a ticket reference or a second approver: [CONFIRM WITH CLIENT] | — |

## Checked and sound (both reviewers)

- Test cleanup is confined to `spectra_test*`. It drops only non-system collections, never `dropDatabase`, and checks the connected database name before dropping.
- Escalation is one transaction, idempotent, opens one case per line, and never posts to the ledger. Reserved totals stay equal to held lines.
- Decisions: re-checked inside the transaction (case open, line open, message uncertain). Release and charge use the same idempotency keys as the automatic paths, so nothing is charged or released twice. Audit and case resolution are in the same transaction.
- Shared limits: keys are built on the server and checked against a strict pattern. Operator filters are wrapped with `trusted()`. A database error fails closed.
- Media: a checksum mismatch is still refused. A missing checksum is only recorded, and the file is quarantined and scanned either way.
- Money stays bigint paise throughout.

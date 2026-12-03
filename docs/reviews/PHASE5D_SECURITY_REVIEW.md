# Phase 5d security review — WhatsApp mock adapter, webhooks, templates, outbox

- **Reviewer:** independent `security-reviewer` project agent (read-only), 03-12-2026
- **Scope:** commits `3ec872a`, `e21a25f`, `bfc243b`
- **Reviewer execution:** `pnpm --filter @spectra/whatsapp test` (8 passed) and `pnpm --filter @spectra/core test` (63 passed). Every finding came from reading the code.
- **Fixes:** commit `5ad4f50`. Verified by `pnpm verify` (151 tests, including 7 new regression tests in `whatsapp-review.integration.test.ts`) and Playwright E2E (30 passed, 4 skipped by design).

| ID | Sev | Finding | Resolution | Regression test |
|---|---|---|---|---|
| 5d-01 | Medium | Consent signals applied regardless of age: a delayed older START could undo a newer STOP, and a captured START could be replayed after the 30-day dedup expiry | Signals older than 7 days (provider retry window, M13 [VERIFY]) or older than the latest consent fact for the number are ignored | Yes |
| 5d-02 | Medium | START removed any suppression, including erasure and staff opt-outs | Only keyword opt-outs are lifted. Erasure suppressions stay. Staff opt-outs stay pending a decision (CONFIRM WITH CLIENT) | Yes |
| 5d-03 | Medium | Export CSVs stored in plain text until the cleanup TTL; erasure did not reach exports or stored webhooks | Files encrypted (AES-256-GCM) and purged by a job scheduled at link expiry. Erasure queues `erasure.propagate`, which redacts webhook payloads found by keyed phone hash (`contactRefs`) and drops the organization's prepared export files | Yes (2) |
| 5d-04 | Low/Med | Global dedup keys could let one tenant's change suppress another's | Dedup keys are prefixed with the organization | Yes |
| 5d-05 | Low | Tenant-scoped effect contexts reused cross-tenant allow-listed job names | Effects run as `webhook-effects` / `queued-work`, which are not on the allow-list | Covered by existing tests |
| 5d-06 | Low | WABA in the payload not compared with the mapped number's account | Mismatch → quarantined (WA-008) | Yes |
| 5d-07 | Low | Health refresh could revive a number disconnected concurrently | Update conditional on live status and version | — |
| 5d-08 | Low | Fixed 60-second lease: long imports could be re-dispatched | Lease heartbeat while the handler runs, fenced on the current lease. Import outcome written only while `running` | Existing outbox tests |
| 5d-09 | Low | Driver error messages (with key values) stored and logged | `safeErrorText` keeps only the name and code for database errors | Yes |
| 5d-10 | Low | Provider delete by name only; no claim before the external call | Version claim, delete by provider ID (name also passed) | — |
| 5d-11 | Low | Sync could overwrite unsubmitted local drafts; provider data unvalidated; not audited | Conflicts skipped and counted, data validated, `templates.synced` audited | Updated |
| 5d-12 | Low | Missing-secret message omitted the key name | Fixed | — |
| 5d-13 | Low | `.env.local` could load for `NODE_ENV=production` processes | Never loaded when `NODE_ENV=production` | — |
| 5d-14 | Low | Unauthenticated webhook route could be made to buffer many 4 MB bodies; export limit raced | Per-IP limiter (600/min, in-process until Redis) before reading the body. Export limit counted under an organization lock. Template submit limit still counts first (low impact; noted) | Limiter unit test |
| 5d-15 | Low | MFA status copied from the job payload | Accepted snapshot, documented (role and membership are re-resolved when the job runs) | — |

**Not checked by the reviewer:** E2E specs, UI components, real Meta field shapes ([VERIFY]), the `meta-cloud` adapter (not built).

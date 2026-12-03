# Phase 5f reviews — campaigns

- **Reviewers:** independent `security-reviewer` and `billing-integrity-reviewer` project agents (read-only), 03-12-2026
- **Scope:** commits `4cc8ef1`, `dcf9f6a` (diff against `333c42e`)
- **Reviewer execution:**
  - Both reviewers ran the campaign integration tests: 6 passed.
  - Neither ran `pnpm verify` or E2E.
  - Every finding came from reading the code; none was reproduced by the reviewers.
- **Fixes:** commit `a7a3055`, verified by:
  - `pnpm verify`: 233 tests, including 5 new regression tests in `campaigns.integration.test.ts`.
  - Playwright E2E: 36 passed, 8 skipped by design.
  - `pnpm audit`: clean.

## Billing integrity (3 High, 6 Medium, 4 Low)

| ID | Sev | Finding | Resolution | Test |
|---|---|---|---|---|
| 5f-B01 | High | A retried launch summed a fresh evaluation while stale rows of the same attempt survived (reserve ≠ lines) | Rows of the attempt are deleted before materializing; total and line count are aggregated from the stored rows inside T2 | Yes |
| 5f-B02 | High | Cancel during a batch: rows returned to pending afterwards (or with expired leases) were never released | The cancel finisher recovers leases and re-queues itself for live leases; the runner re-queues it; maintenance re-runs it while unsent rows remain | Yes |
| 5f-B03 | High | Definitive failures released only at the end of the batch (crash lost releases; lines had no deadline) | Message, recipient and release commit in one transaction; the deadline is set before the provider call; recovery releases failed messages | Covered |
| 5f-B04 | Medium | A billable delivery after a failure was never charged | Charged once as a late settlement (`settle:{messageId}`) | Yes |
| 5f-B05 | Medium | Releases did not check that the row was still owned (cancel vs runner, lease takeover) | Only rows whose state update matched are released | Yes |
| 5f-B06 | Medium | Re-pricing did not wait for in-flight rows and could touch claimed rows; reused messages kept an old snapshot; concurrent re-pricing | Waits for live leases (re-queues), only `pending` rows, one re-pricing at a time, snapshot refreshed when the message is claimed | — |
| 5f-B07 | Low | Fallback settlement lost the provider category; settled silently without a line | Category passed; `settle_without_line` case | — |
| 5f-B08 | Medium | Report "charged" ignored BR-025 differences and late charges; queued double-counted | Charged = Σ ledger SETTLE for the campaign; queued = pending/dispatching recipients | Yes |
| 5f-B09 | Medium | One failing tenant stopped maintenance for all; status effects used short transaction retries | Per-item isolation with error logging; webhook effects retry like money transactions. A per-wallet settlement lease and per-wallet dedup arrive with BullMQ (R25) | — |
| 5f-B10 | Low | Failed or dead launch jobs left a permanent lock; `fail()` could delete a committed attempt's rows | Whole job handled; `failLaunch` never touches a committed attempt; stale locks cleared after 10 min | — |
| 5f-B11 | Low | A pause during launch was overridden | Pause refused while a launch prepares | — |
| 5f-B12 | Low | Pending-reconciliation counter from a stale read | Fresh read and checked updates | — |
| 5f-B13 | Medium | No invariant, concurrency or fault tests | `campaignLineViolations` (Σ open lines = held, open count, I5) plus 5 regression tests. Property-style I5/I6 tests per §5 transition remain to be added (tracked) | Yes |

## Security (3 Medium, 8 Low, 1 Info)

| ID | Sev | Finding | Resolution | Test |
|---|---|---|---|---|
| 5f-S01 | Medium | Approval bypass by racing an edit with launch; scheduled drafts | Version- and status-matched launch lock; approval re-checked in the launch job | Yes |
| 5f-S02 | Medium | Erasure did not reach recipients and messages | `erasure.propagate` redacts phone and variables in campaign recipients and messages (mock status payloads in the outbox expire with finished events after 7 days) | Yes |
| 5f-S03 | Medium | Unbounded audience evaluation in the web process; heavy live polling | Projection of needed fields; 10 estimates/launches per user per minute (per process until Redis); live view every 5 s. Moving large evaluations to a job is deferred | — |
| 5f-S04 | Low | Estimate allowed for cost-only roles; full content in the view | Estimate needs `campaigns.edit`; content and audience hidden from roles without edit | — |
| 5f-S05 | Low | Approver could be the creator | Refused for non-owners (matrix note) | Yes |
| 5f-S06 | Low | Small duplicate-send window on lease takeover | Atomic attempt claim; fence requires a live lease | — |
| 5f-S07 | Low | Blockers checked per batch only; phone not compared | Blockers re-checked on the 2 s poll; snapshot phone must equal the contact's | — |
| 5f-S08 | Low | `parked_status_events` not tenant-guarded | **Accepted exception** (like `webhook_events`): platform-level store, no personal data, org taken from the number mapping; re-correlation runs per org in a tenant context | — |
| 5f-S09 | Low | Custom-field key could hit prototype members | `Object.hasOwn`; keys must be defined custom fields | Yes |
| 5f-S10 | Low | Unknown control operation fell through to cancel | Enum check | — |
| 5f-S11 | Low | Internal error text returned to the browser | `INTERNAL` mapped to the generic message (campaign and billing actions) | — |
| 5f-S12 | Info | Launch job does not re-resolve the requester | Accepted: the launch was authorized when requested; approval and blockers are re-checked when the job runs | — |

**Not checked by the reviewers:** Real Meta status payload shapes ([VERIFY]), throughput and lease timing under load, BullMQ (not built), the E2E suite.

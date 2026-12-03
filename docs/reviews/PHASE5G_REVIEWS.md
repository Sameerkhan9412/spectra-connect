# Phase 5g reviews — shared inbox and realtime

- **Reviewers:** independent `security-reviewer` and `billing-integrity-reviewer` project agents (read-only), 03-12-2026
- **Scope:** commits `cabbfd0`, `ec5ec2b`
- **Reviewer execution:**
  - Security ran the inbox integration tests: 6 passed.
  - Billing integrity ran the inbox tests (6 passed) and the campaign and billing tests (36 passed).
  - Neither ran `pnpm verify` or E2E.
  - Every finding came from reading the code.
- **Fixes:** commit `15be6fa`, verified by:
  - `pnpm verify`: 243 tests, including 4 new regression tests in `inbox.integration.test.ts`.
  - Playwright E2E: 38 passed, 10 skipped by design.
  - `pnpm audit`: clean.

## Billing integrity (1 High, 4 Medium, 2 Low, 3 Info/test)

| ID | Sev | Finding | Resolution | Test |
|---|---|---|---|---|
| 5g-B01 | High | Single sends ignored plan-scoped prices (estimate and charge differed) | Plan code passed to the reservation | Yes |
| 5g-B02 | Medium | Idempotency key depended on conversation state (retry could send and charge twice) | Key = user + client request key only | Yes |
| 5g-B03 | Medium | Text sends had no callback data; a lost provider ID left a billable reply uncharged | Callback data on text sends; provider ID persisted on its own | Covered |
| 5g-B04 | Medium | A failing "accepted" transaction turned accepted sends into "unknown" (mock IDs collided) | Provider ID written separately; duplicate → case; mock IDs unique per message | Covered |
| 5g-B05 | Medium-Low | Throttled sends dead-lettered with funds held 30 days | Last retryable attempt fails and releases | Yes |
| 5g-B06 | Low | Expired single-send lines did not update the message | Message → `failed_unreconciled` (unknown) and settlement state released | Yes |
| 5g-B07 | Low | Late settlement with an unpriced category failed forever | Falls back to the line's category with a case | — |
| 5g-B08 | Info | Single-send settlement safety net could settle without a ledger entry | Batch settlement limited to campaigns; missing line → case | — |
| 5g-B09 | Info (pre-existing) | Settled → reversed not wired | **Deferred**: needs provider confirmation semantics [VERIFY]; tracked | — |
| 5g-B10 | Test gaps | — | Regression tests for B01/B02/B05/B06; concurrency and fault-injection tests remain open (tracked) | — |

## Security (2 High, 4 Medium, 5 Low)

| ID | Sev | Finding | Resolution | Test |
|---|---|---|---|---|
| 5g-S01 | High | Erasure missed inbox texts, notes, previews, BSUID and BSUID-only senders | All redacted or deleted; BSUID unset; propagation always queued; BSUID hash in webhook refs | Yes |
| 5g-S02 | High | Merging a phone owned by another contact failed the webhook forever (lost STOP, blocked later changes) | Conflict audited instead of written; storage in its own transaction; per-change failure isolation | Yes |
| 5g-S03 | Medium | STOP from BSUID-only senders ignored; templates allowed without phone | STOP resolved via the contact's phone; templates need a phone until BSUID signals are supported | Yes |
| 5g-S04 | Medium | Unread counts unindexed | Index `{organizationId, conversationId, direction, providerAt}` | — |
| 5g-S05 | Medium | Unbounded streams and refetch storms | 3 streams per user (per process until Redis); coalesced refetch, conversation only when concerned | — |
| 5g-S06 | Medium | Open inbox kept idle sessions alive | Stream revalidation does not record activity | — |
| 5g-S07 | Low | Worker did not re-check consent/window | Re-checked before the send claim; failure releases | — |
| 5g-S08 | Low | Agents could take colleagues' conversations | Self-assign only when unassigned; unassign only own | Yes |
| 5g-S09 | Low | Same as 5g-B02 | See 5g-B02 | Yes |
| 5g-S10 | Low | Provider identifiers stored unvalidated | Parser validates phone digits and BSUID format | — |
| 5g-S11 | Low | Simulation available in staging | Development and test only | — |

**Not checked by the reviewers:** Real Meta payloads for BSUIDs and status pricing on free service replies ([VERIFY]), and stream behaviour under load.

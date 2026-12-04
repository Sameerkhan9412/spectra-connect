# Phase 6b Review Record

| Field | Value |
|---|---|
| Increments | 6a follow-up (D-064…D-068, commit `e936e98`) and 6b, the Meta Cloud API adapter (commit `9c452c4`) |
| Reviewers | Independent `security-reviewer` (6b) and `billing-integrity-reviewer` (both commits), run in the background, read-only |
| Date | 04-12-2026 |
| Result | No Critical or High findings. Both reviewers found the same Medium issue (6b-S01 = 6b-B01). It is fixed with regression tests |

Every result comes from mocked HTTP and local test databases. No request was sent to Meta, Resend or any other external service.

**Reviewers' own runs:**
- The security reviewer ran the whatsapp, config and account-ref tests: 40 passed.
- The billing reviewer ran the whatsapp tests: 28 passed. They did not run the core integration tests.
- After the fixes, the full suite was run separately (see the 6b report).

## Security review (6b-S01…S10)

| ID | Sev | Finding | Outcome | Regression test |
|---|---|---|---|---|
| 6b-S01 | Medium | A send that got HTTP 5xx with a Meta error body was retried, and could deliver the message twice | **Fixed.** On sends, any 5xx and codes 1, 2, 131000, 131016 and 133004 now give `ambiguous`, with no retry. Only 429 and throttling codes are retried | `meta-cloud.test.ts`: "a timeout, a dropped connection, a gateway page…" (four ambiguous cases with one request each; a 429 is retried) |
| 6b-S02 | Low | The token was sent to any `*.fbsbx.com` host | **Fixed.** Only the exact host `lookaside.fbsbx.com` is accepted | "never sends the token to a host outside Meta" (`other.fbsbx.com` is refused) |
| 6b-S03 | Low | A media ID of `..` resolved to the Graph root | **Fixed.** Media IDs made only of dots are refused | Allowlist and token test (`..` is refused for both send and download) |
| 6b-S04 | Low | A missing `sha256` was accepted silently | **Partly fixed.** A missing checksum is now logged as a warning. The file is still scanned and sniffed. Failing closed waits until 6g has confirmed the field | Inspection; [VERIFY 6g] |
| 6b-S05 | Low | The base URL override was not limited to tests | **Fixed.** A host other than `graph.facebook.com` is refused unless `NODE_ENV=test` | Inspection (constructor guard) |
| 6b-S06 | Low | An account connected by the mock flow could be sent to Meta with fake credentials | **Fixed.** The account reference takes the provider from the stored account, and the adapter refuses other providers | Adapter test (`INVALID_ACCOUNT`, health refused); `account-ref.test.ts` |
| 6b-S07 | Low | Recipient numbers without `+` were accepted | **Fixed.** A leading `+` is required | Allowlist test |
| 6b-S08 | Info | The allowlist rule depends only on `APP_ENV` | **Accepted.** Production also refuses every mock adapter. A separate "live approved" marker is a 6g decision | — |
| 6b-S09 | Info | Template creation and uploads are retried after a 5xx | **Accepted.** The worst case is a duplicate upload, which expires, or a duplicate-name rejection | — |
| 6b-S10 | Info | A token that failed to decrypt threw out of the campaign batch | **Fixed.** The token is left out, and the real adapter refuses the send as `NO_ACCESS_TOKEN` (not retried, reservation released) | `account-ref.test.ts` |

## Billing-integrity review (6b-B01…B02, 6a1-B01…B06)

| ID | Sev | Finding | Outcome | Regression test |
|---|---|---|---|---|
| 6b-B01 | Medium | Same as 6b-S01: a message Meta may have sent and billed could be re-sent, or have its reservation released | **Fixed** with 6b-S01. Ambiguous lines are held for reconciliation | As for 6b-S01 |
| 6b-B02 | Low | Slow Meta replies (about 3 × timeout) can outlast the 2-minute dispatch lease. Recovery then marks the message unknown, and funds are held until reconciliation instead of being released | **Deferred to 6g.** Retries are now limited to throttling, which narrows this. Sizing the lease per call needs live latency data. Risk R40 | — |
| 6a1-B01 | Low/Medium | Notices compared only the new version's rates, so OTHER-market fallbacks and removed rates were missed | **Fixed.** Every category and market in either version is compared. Removed rates show "no longer offered" | `billing.integration.test.ts` "6a1-B01/B05" |
| 6a1-B02 | Low | One organization's failure stopped notices for the rest, with no record | **Fixed.** Each organization is handled separately and failures are logged. The job then fails, so the outbox retries it (idempotent per organization). Dead-letter alerting is in R41 | Inspection |
| 6a1-B03 | Low | Two first-ever verifications at the same time could both skip the notice rule | **Fixed.** The rule is checked again inside the transaction (CONFLICT) | Inspection |
| 6a1-B04 | Low | (a) Schedules made before D-066 started without approval. (b) Resuming into "start now" recorded no approval. (c) The message said "prices rose" when the audience had changed | **Fixed.** (a) Pauses with `COST_APPROVAL_REQUIRED`. (b) Writes a `campaign.cost_approved` audit. (c) Reworded to "the cost rose" | `campaigns.integration.test.ts` "6a1-B04" |
| 6a1-B05 | Info | A back-dated, already superseded version still sent notices | **Fixed.** Resolution is checked at `max(now, effectiveFrom)` | "6a1-B01/B05" |
| 6a1-B06 | Info | The audit for an urgent, below-cost version kept only the urgent reason | **Fixed.** Both reasons are recorded | Inspection |

## Not checked

- Any live Meta behaviour: 5xx semantics, hosts, payload shapes. These are listed for 6g in `META_CLOUD_ADAPTER.md` §6.
- Resend. It has no adapter yet; that comes in 6f.

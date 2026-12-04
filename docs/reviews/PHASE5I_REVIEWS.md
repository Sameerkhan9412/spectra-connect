# Phase 5i reviews — admin and reporting

- **Scope:** commit `55c1ab5` (diff against `940425d`)
- **Fixes:** commit `59e36a0`, verified by:
  - `pnpm verify`: 266 tests, including 4 new regression tests in `admin.integration.test.ts`.
  - Playwright E2E: 44 passed, 16 skipped by design.
  - `pnpm audit`: clean.

## Reviews executed

Four independent read-only reviews ran against the same commit, 03-12-2026:

| Review | Started by | What it ran |
|---|---|---|
| Security review A | This session (`security-reviewer`) | Admin tests: 8 passed |
| Billing-integrity review A | This session (`billing-integrity-reviewer`) | Admin and billing tests: 33 passed |
| Security review B | A separate Claude session on this repository | No tests |
| Billing-integrity review B | A separate Claude session on this repository | No tests |

The B reviews noticed the A-review fixes being written into the working tree while they read. They reviewed only the commit.

Findings that more than one review reported are merged below. The IDs are those of the A reviews, with B-only findings added at the end.

## Billing integrity

| ID | Sev | Finding | Resolution | Test |
|---|---|---|---|---|
| 5i-B01 | High | Replaying a dead job reset its attempt count, so a replayed refund submission could release the refund hold after the provider had already paid it out (double payout) | Attempts are never reset. A `replays` counter grants a new set of tries | Yes |
| 5i-B02 | Medium-High | An adjustment record created outside the money transaction could be left "pending" after a failed apply. A second admin could then approve it, giving a double credit | The record, ledger entry and audits are written in one transaction. Organizations without a wallet leave nothing behind | Yes |
| 5i-B03 | Medium | Dual approval could be avoided by splitting an adjustment into several smaller ones | The threshold applies to the admin's 24-hour total for that organization. Each adjustment is capped at ₹10,00,000 (PLACEHOLDER) | Yes |
| 5i-B04 | Medium | Reports summed the reserved price, not the price actually charged (they differ when WhatsApp bills a different category) | The charged amount is recorded on the message at settlement, and spend, usage and CSV use it | Yes |
| 5i-B05 | Low-Med | Messages awaiting batched settlement were in neither total | Counted as held | — |
| 5i-B06 | Low | A rejection racing an approval still wrote "rejected" | Done in a transaction; a lost race returns CONFLICT; the reason is stored | Yes |
| 5i-B07 | Low | Requesters could not withdraw a request; revoked requesters' requests could still be approved | Withdraw added; approving a revoked requester's request is refused. Expiry of pending requests: **deferred** | Yes |
| 5i-B08 | Low | The approver's reason was not recorded | Stored on the record and in both audit logs | Yes |
| 5i-B09 | Low | Request audit written outside the create; closed organizations accepted | Same transaction; deleted and closing organizations refused | Yes |
| 5i-B10 | Low | Threshold hard-coded in the UI; raw paise entry | Threshold read from config; example amounts and the "debit becomes owed" note. Live ₹ preview: **deferred** | — |
| 5i-B11 | Info | Charges are grouped by send day, not settlement day | **Accepted and documented** (see the report) | — |

**Added by billing review B:**
- **Duplicate form submission posted twice.** Fixed: each adjustment form carries a one-time key. Covered by a regression test.
- **Below-cost reason missing in pricing verification.** Fixed: the field was added.
- **Dual-approval threshold read as a number.** Fixed: it is now parsed from whole-paise digits.
- **Suspension pause not atomic.** Fixed: retries finish the pause. `launching` campaigns are caught by the send-time blocker.
- **Case resolution without re-auth or outcome.** Fixed: re-auth is required and the note is recorded in the audit.
- **Headline "sent" included failures.** Fixed: renamed to "attempted".
- **Ledger key name differs from the design (`adjustment:` vs `adjust:`).** Accepted: the design document will be aligned.
- **Report window not aligned to local midnight.** Deferred.

## Security

| ID | Sev | Finding | Resolution | Test |
|---|---|---|---|---|
| 5i-S01 | Medium | Admin MFA relied on the account flag. A "trusted device" cookie could skip the code at sign-in | Trusted devices are disabled for every sign-in. Sessions that predate 2FA were already revoked in 5b | — |
| 5i-S02 | Medium | Owner notices were best-effort and left out the details | Queued in the same transaction and sent by the worker with retries, including scope, duration, ticket and reason | Yes (E2E) |
| 5i-S03 | Medium/Low | Dual approval could be split | See 5i-B03 | Yes |
| 5i-S04 | Low | A rejection racing an approval | See 5i-B06 | Yes |
| 5i-S05 | Low | Orphan adjustment records; deleted organizations accepted | See 5i-B02 and 5i-B09; grants refused for deleted organizations | Yes |
| 5i-S06 | Low | Organization flag IDs not normalized or checked | Lower-cased; the organization must exist | Yes |
| 5i-S07 | Low | The campaign flag was checked only at launch | Now also checked at resume, scheduled start and every batch; the inbox flag is re-checked in the worker | — |
| 5i-S08 | Low | Support agents saw campaign metrics | They see conversation messages only, with no campaign count | Yes |
| 5i-S09 | Low | The CSV guard missed leading spaces and full-width characters | Hardened | Yes |
| 5i-S10 | Low | Unbounded in-memory export | 10 exports per user per minute. Streaming and the 100k cut-off notice: **deferred** | — |
| 5i-S11 | Low | Audit gaps: flag before value, case notes, revocations, CLI reason | Fixed | Yes |
| 5i-S12 | Low | The CLI did not check verification and reported false revocations | Fixed; revoking also ends open support grants | — |
| 5i-S13 | Info | The ops view showed error messages | Error class only | — |
| 5i-S14 | Info | Admin actions revealed "administrators only"; timeouts hard-coded | Actions now answer "not found". Configurable timeouts: **deferred** | — |

**Added by security review B:**
- **An admin could cancel a customer's deletion request (Medium).** Fixed: only active ↔ suspended are allowed. Covered by a regression test.
- **Suspended organizations could not remove members, record opt-outs, erase contacts, request deletion or cancel billing.** Fixed: these are now allowed. CONFIRM WITH CLIENT.
- **Break-glass scope not validated in the service.** Fixed: `media` is no longer a scope until it has a reader.
- **Short phone numbers were not masked.** Fixed: they are always masked.
- **`grantPlatformAdmin` was exported without authorization.** Fixed: it was removed, and only the CLI grants admin rights.
- **Report input errors caused a 500.** Fixed: they now return a validation error.
- **A malformed organization ID showed an error page.** Fixed: it now returns 404.
- **Content reads were missing from the organization's audit log.** Fixed: they are now recorded there.
- **Admin area shares the tenant origin.** Deferred: a separate admin origin is planned for deployment.
- **Export is a GET request.** Accepted: it only writes an audit entry and leaks no data.

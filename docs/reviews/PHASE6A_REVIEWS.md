# Phase 6a Review Record

| Field | Value |
|---|---|
| Increment | 6a: notifications and email adapter (sink only), owner two-factor recovery, adjustment expiry, pricing drafts in the admin console, streamed CSV export |
| Reviewed commit | `f2cb989` (compared with `e34a5eb`) |
| Reviewers | Independent `security-reviewer` and `billing-integrity-reviewer` agents, run in the background, read-only |
| Date | 03-12-2026 |
| Result | No Critical or High findings. 1 Medium from each reviewer, both fixed with regression tests |

Every result below comes from mock providers and local test databases. No real email, WhatsApp, payment or scanning service was used.

## Security review (6a-S01…S10)

| ID | Sev | Finding | Outcome | Regression test |
|---|---|---|---|---|
| 6a-S01 | Medium | Cancel and apply could race. The reset ran before the `scheduled → completed` update, so a cancel in that gap reported "nothing was changed" while the reset still happened, and no completion was audited | **Fixed.** The job first claims the record (`scheduled → applying`, conditional on being due) and only then resets. A cancel that lands first wins; once claimed, cancel is refused. A stuck `applying` record is retried safely because the reset is idempotent per recovery | `6a-S01/S05` in `admin.integration.test.ts` (the owner cancels *during* the reset and gets CONFLICT; the audit trail is complete) |
| 6a-S02 | Low | The owner could cancel without re-authentication, so someone holding a stolen signed-in phone could block recovery indefinitely | **Fixed.** Cancelling needs AUTH-010 re-authentication (password, plus the code if available). The account page shows the confirm dialog | Recovery test 3 (`REAUTH_REQUIRED` without a fresh re-auth); E2E recovery journey |
| 6a-S03 | Low | The per-person limit applied only after a *completed* recovery | **Fixed.** Every request for the person in the last 30 days counts (maximum 3, PLACEHOLDER). After an owner's own cancellation, a new request is refused until someone escalates. Both refusals are audited as limit hits | Recovery test 3 (request after an owner cancel → `RATE_LIMITED`) |
| 6a-S04 | Low | Different errors revealed whether an account exists, owns an organization, is an admin or has two-factor. Failed lookups were neither audited nor limited | **Fixed.** Every ineligible case gets the same "not found" answer. Each miss is audited (`mfa_recovery.lookup_failed`, masked email) and limited to 5 per administrator per 24 h (PLACEHOLDER). *Accepted:* the daily request limit is count-then-create, not atomic, so a burst of simultaneous requests can exceed it slightly. It is still bounded by re-auth, the second approval and the audit trail | `6a-S04` |
| 6a-S05 | Low | Apply did not re-check that both approving admins were still active | **Fixed.** If either admin has been deactivated, the recovery is cancelled instead ("An approving administrator is no longer active") | `6a-S01/S05` |
| 6a-S06 | Low | The "two-factor turned on" notice used a per-session dedup key, so a second enable in the same session within 7 days was dropped | **Fixed.** One key per event | Covered by existing notice tests; review by inspection |
| 6a-S07 | Info | The notification link guard allowed `/\host` | **Fixed** (defence in depth: links come only from the catalogue). Backslashes are now refused | Inspection |
| 6a-S08 | Info | Email delivery checked membership, not the role the notice is for | **Fixed.** Recipients must still hold an audience role when the email is sent | Notification tests (role-based audience) |
| 6a-S09 | Info | A failed security notice turned a completed two-factor change into an error response | **Fixed.** The failure is logged as a warning (no personal data) and the response is unaffected | Inspection |
| 6a-S10 | Info | False "expired" on old adjustments (same as 6a-B01) | **Fixed** with 6a-B01 | `6a-B01` |

## Billing-integrity review (6a-B01…B08)

| ID | Sev | Finding | Outcome | Regression test |
|---|---|---|---|---|
| 6a-B01 | Medium (temporary) | An adjustment created before 6a was reported as "expired" on its first decision even inside its 7-day window. That invited a duplicate request, and both could be approved | **Fixed.** After backfilling the deadline, the record is read again, and the request is refused only if the deadline has really passed; otherwise the decision goes ahead | `6a-B01` (old record decided normally inside its window; past the window it is refused and marked expired) |
| 6a-B02 | Low | The concurrency test never made the in-transaction deadline guard the deciding check | **Fixed.** A new test passes the pre-check and lets the deadline pass before the transaction, for both approve and reject: result CONFLICT, no ledger entry, status unchanged | `6a-B02` |
| 6a-B03 | Low | Only the requester was told about expiry, even after losing admin access. Expiry triggered by an admin's decision was audited as the scheduler | **Fixed.** Every active administrator is emailed; the requester is included only while still an admin. The triggering admin is recorded in the audit (`triggeredBy`) | `expires undecided requests…` (both admins emailed) |
| 6a-B04 | Low | Loose markup parsing: an empty value became 0, `1e3` and `0x10` were accepted, and any unknown type was treated as fixed paise | **Fixed.** The type must be `bps` or `fixed`, and the value a whole number of 1–7 digits | E2E pricing draft; inspection |
| 6a-B05 | Low | A version whose start date has already passed takes effect at verification with no notice | **Partly fixed.** The verification audit records `effectiveFrom`, plus `effectiveFromPassed` and `activeFrom` when the date has passed. Past dates are still allowed: they are needed to activate a version immediately, and the existing tests rely on that. Prices are never rebilled retroactively. **Customer notice before price changes is a business policy: CONFIRM WITH CLIENT** | Pricing test (`effectiveFromPassed` in the audit) |
| 6a-B06 | Low | The audited export row count is the planned count, even if the download is cut off | **Fixed.** The audit field is now `rowsPlanned`. The route logs `rowsStreamed` when the export completes, fails or is aborted | Inspection; existing export tests |
| 6a-B07 | Low | An email is sent before its row is marked sent, so a crash in between duplicates the email on retry | **Deferred to 6f.** The real provider adapter must honour the idempotency key we already send. The dev sink cannot duplicate anything real | — (6f acceptance item) |
| 6a-B08 | Info | The worker refused to start without an email adapter, which would block money jobs in staging and production | **Fixed.** The worker starts and warns; email jobs retry and then dead-letter until an adapter is configured | Worker tests; inspection |

## Found during E2E (not by the reviewers)

| ID | Finding | Outcome |
|---|---|---|
| 6a-E01 | Every re-auth dialog used the same element IDs (`reauth-password`, `reauth-code`, `reauth-title`). On pages with several admin forms, the open dialog's labels pointed at a hidden dialog's fields, which is an accessibility defect (labels not associated with their inputs). | **Fixed.** Each dialog now gets unique IDs (`useId`). |
| 6a-E02 | After an owner cancelled a reset, a page refresh could remove the confirmation before it was seen. | **Fixed.** The server renders the confirmation for 10 minutes after the owner's own cancellation. |

## Not checked by the reviewers
- Behaviour against real external services. None were used: email, Meta, Razorpay, Cloudinary and ClamAV are all mocked or simulated.
- The runbook content, which needs legal and client review.
- Old pending adjustments in the actual Atlas dev database (not queried).

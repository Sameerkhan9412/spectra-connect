# Phase 5f checkpoint report — campaigns

**Date:** 03-12-2026 · **Commits:** `4cc8ef1`, `dcf9f6a`, `a7a3055` (review fixes) · **Status:** awaiting approval · **Approval that started it:** D-048

## Delivered
- **Drafts with autosave** (CAM-001):
  - Number, approved template, audience (tags, groups, segments).
  - A mapping for each template variable: contact field, custom field or fixed text, with an optional fallback (CAM-015).
  - Live preview of the message.
- **Eligibility and cost** (CAM-002/003, BR-028, CRM-011):
  - Per-reason exclusions: no consent for the template's scope, opted out, suppressed, invalid number, missing variable, erased, no price, duplicate.
  - Cost estimate from the verified (or, in dev, synthetic) pricing version, priced per recipient market.
  - Available balance and shortfall, with a recharge link.
- **Approval** (CAM-004), when the organization requires it:
  - Marketers submit; owners and admins approve or reject with a comment.
  - The approver must not be the creator, except for owners.
  - Approval is re-checked when the launch runs.
- **Launch with full reservation** (CAM-005/006, BILLING_DESIGN §4.1):
  - A launch lock, then a queued launch job.
  - The job takes an immutable recipient snapshot.
  - It reserves the full total in one transaction (no partial launch), with insufficient-funds and shortfall handling.
  - The pricing version is pinned.
- **Scheduling** (CAM-011): at least 5 minutes ahead. Funds are reserved at the start time. A start missed by more than 60 minutes ends as "missed".
- **Sending** (LLD §8, CAM-007/014, MSG-005/007/008):
  - Batches of 50.
  - Organization-level blockers (subscription, amount owed, number, template, category change) pause the campaign.
  - Recipient-level checks with fresh reads exclude and release.
  - Leases with fencing and crash recovery.
  - An atomic attempt claim before the provider call.
  - Ambiguous outcomes are never resent.
  - Pacing follows the number's per-second limit (per process until Redis).
- **Statuses and billing** (MSG-002/003, BILL-014/016, BR-025):
  - The organization comes only from the number mapping.
  - States only move forward by rank.
  - Unknown messages are parked and re-matched by callback data.
  - Only billable `delivered`/`read` events settle, in per-organization batches, at the provider's category.
  - Failures and non-billable events release the line.
  - A late billable event is charged once.
  - Deadlines: 30 days for delivery, 72 hours for unknown outcomes.
- **Controls:**
  - Pause, resume and cancel (CAM-008). Cancel releases every unsent line.
  - Auto-pause on failure rate (CAM-016).
  - Auto-cancel after 14 days paused, with notice (CAM-017).
  - A Meta template category change (TPL-008) pauses the campaign. Resume re-prices the remaining lines in batches and re-checks consent for the new category.
- **Financial close** (SM-001): completed or cancelled campaigns move to "Closed" once every line is settled or released.
- **Screens:**
  - Campaign list.
  - Editor: setup, audience, content, review & cost, send/schedule/approval.
  - Live view: every recipient's state adds up to the snapshot, plus a money panel (reserved, charged from the ledger, returned, still held) and failure reasons.
- **Erasure** (PRIV-006) now also redacts campaign recipients and outbound messages.

## Verification (executed 03-12-2026)
| Check | Result |
|---|---|
| `pnpm verify` | PASS: 233 tests (core 106, billing-math 47, web 21, auth 12, payments 9, config 9, whatsapp 8, worker 7, database 5, shared-types 5, logger 4) |
| Campaign integration tests | 11 passed. Covered: full lifecycle to "Closed", charging 40 paise for 2 delivered and releasing 1 failure; launch guards and roles; pause/resume/cancel; scheduled and missed starts; template category change with re-pricing; tenant isolation of status webhooks; and the review regressions (retry launch, cancel during a batch, late billable after failure, approval re-check, erasure). Wallet and line invariants were checked after each |
| Playwright E2E (production build + worker; desktop and 360 px; axe) | 36 passed, 8 skipped by design. New: a two-contact campaign from draft to "Closed" charging ₹0.40, and the campaign list at 360 px |
| `pnpm audit --audit-level high` | No known vulnerabilities |
| Independent security review | Executed: 3 Medium, 8 Low, 1 Info |
| Independent billing-integrity review | Executed: 3 High, 6 Medium, 4 Low |
| Review fixes | All fixed, accepted or deferred with reasons; see `docs/reviews/PHASE5F_REVIEWS.md` |
| Real WhatsApp sends, Atlas, Upstash, CI | NOT EXECUTED (mock provider only; no credentials or remote) |

## Decisions needed (proposed defaults)
1. **Lateness window for scheduled starts.** Proposed: 60 minutes, configurable [PROVISIONAL]. Beyond it the campaign ends as "Not started: missed start time".
2. **Thresholds.** Proposed: keep the provisional defaults. Auto-pause when more than 20% of at least 200 attempts fail (CAM-016). Auto-cancel after 14 days paused, with a 48-hour notice (CAM-017).
3. **Throughput.** Proposed: campaigns run on the MongoDB-polling outbox until `REDIS_URL` is provided. Rate limits are per process, and settlement jobs are per message. For realistic volumes (NFR-007), add Upstash Redis (free tier) to enable BullMQ fan-out, shared rate limits and per-wallet settlement deduplication.
4. **Pricing market.** Proposed: market = the country of the E.164 number, falling back to an "OTHER" rate [VERIFY Meta market definitions before real prices are entered].

## Known limits and deferrals
- **Should items not built yet:** test send (CAM-013), recipient CSV export (REPORT-002), header media (TPL-005 with media, 5h).
- **WA-011 limits:**
  - Not built: the portfolio 24-hour unique-recipient limit, the provider circuit breaker (FS-42) and the per-org daily cap (SEC-012).
  - The per-number rate is per process.
- **Property-style tests** for I5/I6 at every SM-003 transition are still to be added (5f-B13). Line reconciliation exists as `campaignLineViolations`.
- **Large audiences** are evaluated in the request (capped at 100,000 and rate-limited). Moving evaluation to a job is deferred (5f-S03).
- **Message records:** inbound messages, conversations and the 24-hour window arrive with the inbox (5g). Message bodies are not stored for template sends (template plus variables only).
- **Unverified Meta details:** status payload fields, the `biz_opaque_callback_data` echo and pricing categories are [VERIFY] (R26).

## Proposed next increment
**5g — Inbox and realtime** (per D-042):
- Inbound message storage and conversations.
- The 24-hour service window (MSG-001).
- Assignment, notes and quick replies.
- Single sends (MSG-009) with per-message reservations (BILL-029).
- Live updates via SSE (ADR-005).

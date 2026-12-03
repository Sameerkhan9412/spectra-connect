# Phase 5g checkpoint report — shared inbox and realtime

**Date:** 03-12-2026 · **Commits:** `cabbfd0`, `ec5ec2b`, `15be6fa` (review fixes) · **Status:** awaiting approval · **Approval that started it:** D-049

## Delivered
- **Inbound messages** (MSG-006):
  - Stored from signed webhooks, with the organization coming only from the number mapping.
  - Text, buttons, interactive replies, reactions, locations and captions are kept as readable text. Media keeps its provider reference (download and scanning come in 5h).
  - Unknown senders become contacts.
- **Identities** (CRM-016):
  - A contact can be known by phone, by WhatsApp user ID (BSUID), or both. Messages are matched on the BSUID first, then the phone.
  - The two are merged when both appear, and the merge is audited.
  - A phone already used by another contact is recorded as a conflict and never overwritten.
- **Conversations** (INBOX-001/009): one per contact per number. Each has open/pending/resolved status, unread counts per user, a 24-hour window indicator and a last-message preview. A new inbound message reopens a resolved conversation.
- **Replies and templates** (MSG-001/007/008/009, INBOX-003/008, BR-007, §4.1):
  - Free-form replies are only possible within 24 hours of the customer's last message.
  - Outside that window, only approved templates the contact has consented to can be sent; blocked ones show the reason.
  - Opted-out contacts can still receive replies in a window they opened, but no templates.
  - "Send template" on the contact page.
  - A double click or retry sends only once.
- **Billing** (BILL-029):
  - Every send reserves its own cost, in the same transaction as the message and its send job, at the plan's price.
  - It is charged on a billable delivery (at the category WhatsApp reports) and released on failure, a non-billable outcome or a deadline.
  - Unknown outcomes are held for 72 hours.
  - A late billable delivery is charged once.
  - The worker claims each send atomically and never resends after an ambiguous outcome.
- **Team features:**
  - Assignment (INBOX-004): owners and admins assign anyone with inbox access; support agents take unassigned conversations or release their own.
  - Internal notes that are never sent (INBOX-005).
  - Quick replies with `/` (INBOX-006).
  - Search by name or phone (INBOX-007).
  - A "replied in the last 2 minutes" notice (INBOX-010).
- **Live updates** (ADR-005, INBOX-002):
  - Organization-scoped event records carrying IDs only.
  - A Server-Sent Events stream, opened after the permission check and re-validated every 30 s without counting as activity.
  - Up to 3 streams per user, coalesced refetches, and polling as a fallback.
- **Erasure** covers inbox texts, notes, previews, the WhatsApp user ID and stored webhooks.
- **Test mode:** "Simulate a customer message", in development and test only.

## Verification (executed 03-12-2026)
| Check | Result |
|---|---|
| `pnpm verify` | PASS: 243 tests (core 116, billing-math 47, web 21, auth 12, payments 9, config 9, whatsapp 8, worker 7, database 5, shared-types 5, logger 4) |
| Inbox integration tests | 10 passed. Covered: inbound → conversation → reply charged at the service price; window and consent rules with opt-out; assignment, notes, resolve/reopen; BSUID merge; failed and ambiguous sends; MSG-009 permissions and tenant isolation of reads and events; and the review regressions (plan prices, retry idempotency, throttling release, expiry state, erasure, identity conflict with STOP, strict assignment) |
| Playwright E2E (production build + worker; desktop and 360 px; axe) | 38 passed, 10 skipped by design. New: a simulated customer message appears live, the reply is charged ₹0.10 on delivery, then a note, assignment and resolve; the inbox at 360 px |
| `pnpm audit --audit-level high` | No known vulnerabilities |
| Independent security review | Executed: 2 High, 4 Medium, 5 Low |
| Independent billing-integrity review | Executed: 1 High, 4 Medium, 2 Low, 3 Info/test |
| Review fixes | All fixed, or deferred with reasons; see `docs/reviews/PHASE5G_REVIEWS.md` |
| Real WhatsApp, Atlas, Upstash, CI | NOT EXECUTED (mock provider only; no credentials or remote) |

## Decisions needed (proposed defaults)
1. **Templates to contacts known only by their WhatsApp user ID.** Proposed: not allowed until opt-out signals by user ID are supported. Replies inside a window they opened are allowed.
2. **Support agents and assignment.** Proposed: strict reading of the matrix. They take unassigned conversations or release their own; only owners and admins reassign.
3. **Live updates without Redis.** Proposed: events are read from MongoDB every second, with up to 3 streams per user. Redis pub/sub (with `REDIS_URL`) replaces this for production scale.
4. **Deleting notes on erasure.** Proposed: internal notes about an erased person are deleted, because they may contain personal data. Message records stay without their text, for billing and audit.

## Known limits and deferrals
- **Media:** attachments in the composer, and downloading/scanning inbound media, arrive in 5h. Only the provider reference is stored now.
- **Reversals:** provider-confirmed non-billability after a charge (settled → reversed) is not wired, because it is [VERIFY].
- **Not built yet:**
  - Typing/viewing presence (INBOX-010 shows only "replied in the last 2 minutes").
  - Message-text search (INBOX-007 searches name and phone).
  - Quick-reply management screens (the service exists; the UI arrives with the admin pass).
- **Tests:** concurrency and fault-injection tests for single sends are still open.
- **Unverified Meta behaviour [VERIFY]:**
  - Do status payloads carry `pricing` on `delivered` for free service replies? If not, those lines are held 30 days and then released with a case.
  - BSUID field names.
- **Scale without Redis:** realtime and rate limits are per process (R25, R30).

## Proposed next increment
**5h — Media** (per D-042):
- Cloudinary uploads (signed, authenticated delivery) with the mock adapter by default.
- A quarantine-first scanning pipeline (mock scanner).
- Template header media.
- Inbox attachments and inbound media download.

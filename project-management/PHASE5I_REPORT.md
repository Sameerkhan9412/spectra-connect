# Phase 5i checkpoint report — admin and reporting (last Phase 5 increment)

**Date:** 03-12-2026 · **Commits:** `55c1ab5`, `59e36a0` (review fixes) · **Status:** awaiting approval · **Approval that started it:** D-051

## Delivered

### Platform admin console (`/admin`)
- **Access** (ADMIN-001, AUTH-009):
  - A separate area with its own checks. Everyone else gets "not found".
  - Two-factor authentication is required. Admin sessions end after 30 minutes idle or 12 hours.
  - Admin rights are granted only from the command line: `pnpm --filter @spectra/worker admin:grant -- <email> --reason "<why>"`.
- **Organizations** (ADMIN-002/003, TEN-009):
  - Operational facts only: plan, balances, members, numbers, messages in the last 30 days, campaigns and open cases.
  - Suspend or reactivate with a reason and re-auth. Suspension makes the organization read-only, except billing and safety duties, and pauses scheduled and running campaigns.
  - The owner is emailed. Both audit logs record the change.
- **Money** (ADMIN-006, BILL-019/020, U-06):
  - Refund decisions.
  - Wallet adjustments, posted as new ledger entries and never as edits. Each needs a reason, a ticket and re-auth.
  - A second admin must approve once the requesting admin's 24-hour total for the organization exceeds ₹10,000. When only one admin exists, the adjustment is applied and flagged.
- **Cases** (ADMIN-007): reconciliation cases with notes, and resolution with re-auth. This is where payments that never reached a wallet are handled (D-048).
- **Operations** (ADMIN-008): queue depth, dead jobs (with a replay that keeps the attempt count), webhook backlog and open cases.
- **Support access** (ADMIN-009, U-18, "break-glass"):
  - No customer contacts or messages are visible without a recorded reason and ticket.
  - Access lasts at most 4 hours, the owner is emailed, and every read appears in both audit logs.
- **Pricing, plans and flags** (ADMIN-004/005, PLAT-002):
  - Pricing versions can be reviewed and verified.
  - Plans are listed.
  - Feature switches for campaigns, uploads and inbox replies can be set per organization, plan or globally. They only turn features off or back on and never grant permissions.
- **Audit** (ADMIN-010): the platform audit log, with before/after values and reasons.

### Reports for customers
- **Overview dashboard** (REPORT-001/004/005):
  - Shows delivered, sent, waiting, failed and "outcome unknown" separately; unknown is never counted as delivered.
  - Also shows messages received, the amount charged, balances and active campaigns, for 7, 30 or 90 days in the organization's timezone.
  - Support agents see conversation numbers only.
- **Usage and spend** (REPORT-003): by day and category, with charged and held amounts kept apart.
- **Campaign CSV export** (REPORT-002):
  - Permissioned and audited, with masked phone numbers and protection against spreadsheet formulas.
  - Rate-limited.
  - Includes the amount actually charged.

## Verification (executed 03-12-2026)
| Check | Result |
|---|---|
| `pnpm verify` | PASS: 266 tests (core 135, billing-math 47, web 21, auth 12, payments 9, config 9, whatsapp 8, media 7, worker 7, database 5, shared-types 5, logger 4) |
| Admin and report integration tests | 12 passed. Covered: access rules (MFA, re-auth, metadata only); suspension (read-only, billing still works, campaigns paused, owner notified, audits); flags by scope; adjustments (immediate, single-admin flag, dual approval, self-approval refused, idempotency, splitting, withdrawal, revoked requester, no wallet, cap); cases; dead-job replay; break-glass (scope, other admin, expiry, revoke); overview, usage, CSV (masking, injection, permissions, tenant isolation, audit); and the review regressions |
| Playwright E2E (production build + worker; desktop and 360 px; axe) | 44 passed, 16 skipped by design. New journeys:<br>- a tenant gets 404 on `/admin`;<br>- an admin suspends with re-auth, the owner email arrives and the tenant sees the banner;<br>- the admin reactivates;<br>- content is refused, then granted, and the owner is emailed;<br>- the audit log shows the actions;<br>- the overview and usage pages;<br>- admin and reports at 360 px |
| `pnpm audit --audit-level high` | No known vulnerabilities |
| Independent reviews | 2 security and 2 billing-integrity reviews executed: 1 High, about 10 Medium, the rest Low/Info. All were fixed, accepted or deferred with reasons (`docs/reviews/PHASE5I_REVIEWS.md`) |
| Atlas, Upstash, real providers, CI | NOT EXECUTED |

## Decisions needed (proposed defaults)
1. **Suspended organizations.** Proposed: read access plus billing, plus these safety and privacy duties: manage members, record opt-outs, erase contacts, request deletion, cancel the subscription, set the low-balance threshold. CONFIRM WITH CLIENT.
2. **Dual approval.** Proposed: required once an admin's 24-hour total for an organization exceeds ₹10,000. Each adjustment is capped at ₹10,00,000. With only one admin, adjustments are applied and flagged. All values PLACEHOLDER (U-06).
3. **Trusted devices.** Proposed: no "trust this device" option for anyone, so every sign-in on a two-factor account asks for a code.
4. **Support access.** Proposed: 30 minutes, 60 minutes or 4 hours; contacts or messages only; the owner is emailed every time.
5. **Charged amounts in reports.** Proposed: counted on the day the message was sent, so a late settlement updates that day. Statements by settlement date come from the ledger (wallet page).

## Known limits and deferrals
- **Admin console gaps:**
  - No UI for creating pricing versions (seeded or scripted for now).
  - No owner-MFA reset procedure (AUTH-012), planned for Phase 6.
  - The admin area shares the tenant origin; a separate admin origin is planned for deployment.
- **Exports:** CSV exports are built in memory (rate-limited); streaming is deferred.
- **Pending adjustments:** they don't expire; the requester withdraws them.
- **Process-local limits:** realtime, rate limits and stream caps are per process until Redis (R25, R30).

## Phase 5 summary
With 5i, all increments of Phase 5 (5a–5i, D-042) are complete on mocks. That covers identity, tenancy, contacts, WhatsApp (mock), billing, campaigns, inbox, media, admin and reports.

**Proposed next step:** close Phase 5. Then plan Phase 6 (integrations), which needs your decisions and accounts:
- Atlas/Upstash URLs;
- Razorpay test keys;
- a Meta test number (with PG-1);
- a Cloudinary account;
- an email provider.

Each live integration needs its own approval.

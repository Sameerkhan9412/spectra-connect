# ADR-007: Email adapter with a dev sink; vendor chosen in Phase 6

**Status:** Accepted (Gate 2, D-031); vendor chosen 04-12-2026: **Resend** (D-067) · **Date:** 02-12-2026 · **Requirements:** NOTIF-001, FS-46, U-16, A-09

## Context
Account emails (verification, invitations, resets, alerts) are required. Dev and test must not send real email (NOTIF-001). No vendor facts were verified in this phase.

## Decision
- `EmailSender` interface in `packages/email` with two implementations now: `sink` (writes rendered emails to a local, git-ignored folder and the log, viewable in a dev page) and `mock` for tests.
- Templates are rendered by our code (React Email or plain templates, decided in Phase 4) so the vendor only transports.
- Vendor: **Resend** (D-067), behind the `EmailSender` adapter so a later change is one adapter. Development uses the Resend free plan (3,000 emails/month, 100/day, retrieved 03-12-2026 [VERIFY at 6f]); production uses the free or a paid plan only with approval, never upgraded automatically. The adapter enforces a local daily quota below the plan limit, retries transient failures with backoff, records delivery state and sends our idempotency key. Domain (SPF/DKIM/DMARC), sender address and API key are supplied in 6f. Amazon SES and other AWS services are excluded (D-068).

## Consequences
- + No external dependency or account until it is needed; vendor swap is an adapter change.
- − Real deliverability is untested until Phase 6.

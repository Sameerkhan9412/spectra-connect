# ADR-007: Email adapter with a dev sink; vendor chosen in Phase 6

**Status:** Accepted (Gate 2, D-031) · **Date:** 02-12-2026 · **Requirements:** NOTIF-001, FS-46, U-16, A-09

## Context
Account emails (verification, invitations, resets, alerts) are required. Dev and test must not send real email (NOTIF-001). No vendor facts were verified in this phase.

## Decision
- `EmailSender` interface in `packages/email` with two implementations now: `sink` (writes rendered emails to a local, git-ignored folder and the log, viewable in a dev page) and `mock` for tests.
- Templates are rendered by our code (React Email or plain templates, decided in Phase 4) so the vendor only transports.
- Vendor selection (candidates: Amazon SES, Resend, Postmark, Brevo or similar) happens in Phase 6 with verified free-tier limits, deliverability requirements (SPF/DKIM/DMARC on a domain the client owns) and a cost estimate. No account is created without approval.

## Consequences
- + No external dependency or account until it is needed; vendor swap is an adapter change.
- − Real deliverability is untested until Phase 6.

# Phase 5b — Auth, Onboarding and Team UI: Checkpoint Report

| Field | Value |
|---|---|
| Increment | 5b (D-042) |
| Date | 03-12-2026 |
| Status | Complete; **approved** by the owner (D-045) while the independent security review was still running; its findings are handled at the start of 5c and recorded in `docs/reviews/PHASE5B_SECURITY_REVIEW.md` |
| Commit | `993f456` |

## Delivered
- Carried-over 5a findings: per-account lockout with progressive delay (F9), forced revocation of other sessions on password change (F11), configurable client-IP headers and trusted proxies (F10), 7-day absolute and 12-hour idle session limits in the session guard (F8).
- Re-authentication (password + TOTP when enabled) stored per session; Better Auth logs routed through the redacting logger; Better Auth telemetry disabled explicitly.
- Web runtime: database and auth singletons, server-side session state (active organization, re-auth time), dev email sink, `dev:mongo` local replica-set script (no install needed).
- Screens (platform theme, CR-006): sign-up, email verification, sign-in with TOTP or recovery code, forgot/reset password, two-factor enrolment with QR and one-time recovery codes, onboarding, app shell with role-based navigation and organization switcher, team management (invite, role change, suspend/reactivate/remove, revoke invitations, re-auth dialog), invitation acceptance, account security (sessions, password, MFA status).
- Core: invitation rate limit (20/org/hour), invitation revocation, member listing, audit IP and user agent.

## Verification (executed 03-12-2026)
| Check | Result |
|---|---|
| `pnpm verify` | PASS (9/9 lint and typecheck, boundaries, secrets, build) |
| Unit + integration tests | 86 passed (auth 11 incl. lockout/forced revocation/re-auth with TOTP; core 31; others 44) |
| E2E (Playwright, production build + in-memory replica set) | 26 passed, 2 skipped by design (desktop-only journeys): full owner journey (sign-up → verify → onboarding → forced MFA enrolment with real TOTP → invite marketer → re-auth for billing-manager invite → marketer accepts in a second browser → marketer cannot manage team), lockout message after 10 failures, anonymous redirect, axe on auth/onboarding/app/team pages, mobile 360 px layout |
| Independent security review | RUNNING at approval time → see `docs/reviews/PHASE5B_SECURITY_REVIEW.md` |

## Known limits
- Nonce-based CSP not yet added (theme uses an inline style block; must be allowed when CSP is tightened).
- Super-admin area, owner-MFA reset by platform (AUTH-012), email change (AUTH-011) and account deletion (AUTH-014) not built yet (admin increment 5i / later).
- Real email delivery: dev sink only (ADR-007).

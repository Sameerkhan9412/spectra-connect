# Phase 5a — Security Core: Checkpoint Report

| Field | Value |
|---|---|
| Increment | 5a of Phase 5 (D-042) |
| Date | 03-12-2026 |
| Status | Complete, awaiting approval to start 5b |

## Delivered

| Item | Where | Requirements |
|---|---|---|
| ADR-004 Better Auth spike: argon2id, verified-email gate, DB sessions without cookie cache, reset revokes sessions, TOTP 2FA + 10 backup codes, DB-backed rate limits | `packages/auth` | AUTH-001…007 (base) |
| Request context (AsyncLocalStorage) with actor + tenant; context-safe execution of lazy Mongoose queries | `packages/core/src/context.ts` | TEN-002, LLD §2 |
| Tenant guard plugin: equality-scoped filters, safe updates, aggregate/lookup walking, insert/save/bulkWrite checks, audited allow-listed escape hatch; lint ban on native driver access | `packages/core/src/tenant-guard.ts`, `eslint.config.mjs` | TEN-007, SEC-001 |
| Permission matrix as data (52 actions × 6 roles) + `assertCan` (401/MFA/403/re-auth) | `packages/core/src/authz` | SEC-001, SEC-010, AUTH-004, AUTH-010 |
| Organizations, memberships, invitations (HMAC tokens, email-bound, 7-day expiry, re-validated), role/status changes with TEN-004 rules, last-owner protection under concurrency, SM-008 | `packages/core/src/tenancy` | TEN-001…006, SM-008 |
| Insert-only audit logs (org + platform) written in the same transaction | `packages/core/src/audit.ts`, `models.ts` | AUDIT-001, AUDIT-003 |

## Verification (executed 03-12-2026)

| Check | Result |
|---|---|
| `pnpm verify` (format, lint 9/9, typecheck 9/9, boundaries, secrets, tests, build) | PASS, exit 0 |
| Tests | 77 passed: core 31 (permission matrix generated over every role × action; tenant-guard attacks; tenancy flows; 10 security-review regression tests incl. two concurrency tests), auth 7, plus 39 from Phase 4 packages |
| Independent security review | 19 findings → 14 fixed with tests, 4 scheduled for 5b, 1 accepted (`docs/reviews/PHASE5A_SECURITY_REVIEW.md`) |
| Re-check of review fixes | NOT EXECUTED (regression tests cover each fixed finding) |
| Atlas / Redis checks | NOT EXECUTED (no credentials provided yet) |

## Notable engineering findings
- Mongoose queries are lazy thenables: returning one unawaited from a context callback executed it **outside** the tenant context. `runWithContext` now always awaits inside the context; this also fixed a latent bug in invitation acceptance.
- Better Auth keeps its own collections (`user`, `session`, …); DATA_MODEL §3.1 updated. Its server logs distinguish "User not found" from "Invalid password" (never sent to clients); routed through the redacting logger in 5b.

## Next: 5b (auth, onboarding and team UI)
First the four carried-over security items (per-account lockout F9, absolute/idle session timeout F8, trusted-proxy IP config F10, forced session revocation on password change F11), then: Next.js integration of Better Auth (cookies, CSRF/origin checks), sign-up/verify/login/MFA/reset screens, onboarding (organization creation), org switcher, team management (invite/role/suspend) and the account security page, per UX_SPEC §5.1, §5.2, §5.10; E2E + axe tests; security review; checkpoint.

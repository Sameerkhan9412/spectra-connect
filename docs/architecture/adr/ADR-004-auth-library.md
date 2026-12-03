# ADR-004: Better Auth for identity; own tenancy and authorization

**Status:** Accepted (Gate 2, D-031) · **Date:** 02-12-2026 · **Requirements:** AUTH-001…014, TEN-002/004, SEC-001, D-017; PROVIDER_FACTS A1–A3

## Context
D-017 asked for a comparison of Auth.js and Better Auth at Gate 2. Requirements: email + password with argon2id, email verification, reset, TOTP MFA with recovery codes, revocable DB sessions with revocation within 60 s, re-auth for sensitive actions, brute-force protection, MongoDB storage.

## Comparison (facts verified 02-12-2026)

| Criterion | Auth.js (NextAuth v5) | Better Auth |
|---|---|---|
| Maintenance | Now maintained by the Better Auth team, security fixes; Better Auth recommended for new projects | Active (1.7, 08-2026); company joining Vercel (07-2026) |
| Email + password | Credentials provider discouraged; no hashing, reset or rate limiting built in | Built in, with verification and reset flows |
| TOTP MFA + backup codes | Not built in | 2FA plugin (TOTP, backup codes, trusted devices) |
| DB sessions + revocation | Credentials typically use JWT sessions (prior knowledge, unverified) | DB sessions by default, revocation APIs |
| MongoDB | Adapter exists (prior knowledge) | Official adapter, uses transactions on replica sets |
| Rate limiting | Not built in | Built in (memory, DB or secondary storage) |

## Decision
**Better Auth** for identity (users, credentials, email verification, password reset, sessions, TOTP 2FA, backup codes, rate limiting) with the MongoDB adapter.

Kept in our own code (not delegated to the library): organizations, memberships, roles, invitations, grant rules (TEN-004), the permission matrix and `authz` (SEC-001), re-auth timestamps (AUTH-010), super admin provisioning (AUTH-013). The Better Auth organization plugin is **not** used, because our tenancy rules, states and tests (TEST-001) must stay fully under our control.

Configuration requirements, each to be proven in a Phase 4 spike before Gate 3:
- argon2id via the library's custom password hash/verify hooks (AUTH-002) [VERIFY hook availability].
- Session cookie cache disabled or ≤ 30 s so revocation takes effect within 60 s (AUTH-007).
- Rate-limit storage in Redis/MongoDB (not memory) for multi-instance correctness; our own per-account lockout (AUTH-003) added if the built-in rules do not meet the criteria.
- Identical responses for existing/non-existing accounts (AUTH-003) verified by tests.
- Collections and field names mapped to DATA_MODEL §3.1, or DATA_MODEL adjusted to the library's schema in Phase 4 (recorded as a change).

## Consequences
- + Most AUTH requirements come from a maintained library instead of custom crypto/session code.
- − Library coupling; mitigated by keeping authorization and tenancy outside it and wrapping it in `packages/auth`.
- Fallback if the spike fails: Auth.js is not chosen (maintenance mode); the fallback is a small custom session layer on well-known primitives (argon2, otplib-style TOTP), at higher effort. Any switch returns to you for approval.

## Spike result (Phase 5a, 03-12-2026)

Executed: `packages/auth/src/auth.integration.test.ts` (Better Auth 1.7.28, MongoDB adapter, in-memory replica set) — **7/7 PASS**:
- argon2id via `emailAndPassword.password.hash/verify` hooks (`@node-rs/argon2`, prebuilt, no install scripts); stored hash starts with `$argon2id$`, plaintext never stored (AUTH-002).
- Minimum password length 12 enforced (AUTH-002).
- Sign-in blocked (403) until email verification; database session created after (AUTH-001).
- Identical response for unknown email and wrong password (AUTH-003, response level).
- Cookie cache disabled → `revokeSessions` takes effect immediately (AUTH-007).
- Password reset revokes all sessions; reset tokens expire in 60 min (AUTH-006).
- TOTP 2FA with 10 backup codes; after enrolment, password sign-in returns `twoFactorRedirect` and no session (AUTH-004/005); TOTP verified with an independent RFC 6238 implementation.

Still to build on top (5b): per-account progressive lockout (AUTH-003), idle timeout (AUTH-009), our own `reauthAt` re-auth flow (AUTH-010; Better Auth `freshAge` is not equivalent), routing Better Auth logs through the redacting logger (its server logs distinguish "User not found" from "Invalid password"; never sent to clients).

Data model note: Better Auth uses its own collections (`user`, `session`, `account`, `verification`, `twoFactor`, `rateLimit`) instead of the DATA_MODEL §3.1 `users`/`sessions`/`auth_tokens` names; DATA_MODEL is updated accordingly (recorded as a Phase 5 data-model change).

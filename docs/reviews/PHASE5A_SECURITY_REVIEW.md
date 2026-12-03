# Phase 5a — Independent Security Review Record

| Field | Value |
|---|---|
| Date | 03-12-2026 |
| Reviewer | Project `security-reviewer` agent (read-only; did not write the code). Ran `pnpm --filter @spectra/core test` (21/21) and `@spectra/auth` (7/7); other findings from code reading of our code and installed mongoose 9.13.1 / better-auth 1.7.28 sources — bypasses were confirmed by reading, not by exploit execution |
| Scope | `packages/core` (context, tenant guard, models, audit, authz, tenancy), `packages/auth`, `packages/database` |
| Findings | 19: 3 High (F1, F2, F9), 11 Medium, 5 Low |
| Disposition | 14 fixed in 5a with regression tests; 4 scheduled as the first items of 5b (they need the web session layer; no login endpoint is exposed yet); 1 accepted (F19) |
| Re-check of fixes | **NOT EXECUTED** (author-applied; covered by new regression tests `security-review-5a.integration.test.ts`) |

| ID | Sev | Finding | Status |
|---|---|---|---|
| F1 | High | bulkWrite update/replace could move documents to another tenant | **Fixed**: bulkWrite update and replacement checks; test |
| F2 | High | `$max`/`$min`/`$setOnInsert`/`$rename`/`$unset`/pipeline updates could alter organizationId | **Fixed**: any operator touching organizationId (incl. rename targets) and pipeline updates rejected; replacements must keep the tenant; test (9 attack variants) |
| F3 | Medium | `$lookup` sub-pipelines not walked | **Fixed**: recursive check; non-tenant collections (e.g. Better Auth `account`/`session`) rejected; test |
| F4 | Medium | Native driver access unguarded | **Partly fixed**: ESLint rule bans `.collection`/`.db`/`.watch` in domain code; the `guardedCollection` wrapper is built with the first bulk writer (5e settlement) |
| F5 | Medium | Platform admin escape without MFA; audit observer optional | **Fixed**: MFA required; cross-tenant access refused unless an observer is registered; tests. Break-glass grants arrive with the admin module (5i) |
| F6 | Medium | Audit log mutable via bulkWrite / findOneAndReplace | **Fixed** for org and platform audit models; test. DB-level insert-only role in Phase 9 |
| F7 | Medium | Last-owner write skew under concurrency | **Fixed**: organization version bump serialises membership changes; two concurrency tests |
| F8 | Medium | Session expiry sliding, no absolute cap / idle timeout (AUTH-009) | **5b** (session guard) |
| F9 | High | Per-account lockout missing (AUTH-003) | **5b** (sign-in hooks + counter collection) |
| F10 | Medium | Client IP derivation for rate limits not configured | **5b** (trusted proxies per deployment) |
| F11 | Medium | Password change does not force revoking other sessions (AUTH-007) | **5b** (server-side hook) |
| F12 | Medium | Unverified users could create organizations | **Fixed**: `emailVerified` in actor context; test |
| F13 | Medium | Org "require MFA for all" not enforced | **Fixed**: flag in tenant context, enforced by `assertCan`; test |
| F14 | Low | Invitation not re-validated at acceptance | **Fixed**: inviter must still be active and able to grant the role; org must be active; expiry in the claim filter; test |
| F15 | Low | Session revocation hook optional | **Fixed** (required); moving it to the outbox happens with the worker queues (5d) |
| F16 | Low | Invitation token plain SHA-256 | **Fixed**: HMAC-SHA256 with a dedicated key |
| F17 | Low | No audit of superseded invitations; resend limit; IP/UA in audit | **Partly fixed**: superseded count audited; resend limit and IP/UA in 5b with the web layer |
| F18 | Low | Re-auth requirements not encoded per action | **5b** (with the actions' UI/API) |
| F19 | Low | `assertCan` before tenant-scoped load | **Accepted**: no existence leak (reviewer confirmed); documented deviation from LLD §4 |

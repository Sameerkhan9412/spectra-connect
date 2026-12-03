# Phase 5b — Independent Security Review Record

| Field | Value |
|---|---|
| Date | 03-12-2026 |
| Reviewer | Project `security-reviewer` agent (read-only). Ran auth (11/11) and core (31/31) tests; confirmed R2 with Node; other findings from code reading incl. Better Auth 1.7.28 sources. E2E not run by the reviewer |
| Timing | Report arrived after the owner approved 5b (D-045); fixes applied at the start of 5c |
| Verdict on carried items | F11 fixed; F8, F9, F10 partially fixed → completed below |
| Findings | 12: 1 High (R1), 5 Medium, 6 Low |
| Disposition | 11 fixed with tests; R10 deferred |
| Re-check of fixes | NOT EXECUTED (regression tests added; full `pnpm verify` and 26 E2E pass) |

| ID | Sev | Finding | Resolution |
|---|---|---|---|
| R1 | High | Re-authentication allowed unlimited password/TOTP guessing | Re-auth shares the per-account lockout (atomic reservation); locked → RATE_LIMITED; failures logged; test (`auth-5b`: lockout after 10) |
| R2 | Medium | Open redirect via `next=/\t/evil.com` | Shared `isSafeRelativePath` (control chars, `//`, `\`, same-origin URL check) in login and server; 13-case unit test |
| R3 | Medium | Idle/absolute limits not enforced on `/api/auth/*`; revoke errors swallowed | Native 12 h sliding lifetime (idle); 7-day absolute cap checked in the `/api/auth` route and the session guard; expired rows deleted directly with logging |
| R4 | Medium | Dev email sink could run in production | Config forbids `EMAIL=sink` in production/staging; runtime fails closed for any non-sink mode until a provider adapter exists; invitations use the runtime mailer; config test |
| R5 | Medium | Client-IP headers not required in production; shared bucket risk | `AUTH_IP_HEADERS` required outside development (default only in dev); config test. (The shared-bucket effect was observed in E2E and isolated per test) |
| R6 | Medium | Sessions created before enabling 2FA counted as MFA-verified | Completing 2FA enrolment revokes all other sessions of the user (`completeMfaSetupAction`) |
| R7 | Low | Lockout race (check-then-count) | Attempts reserved atomically before verification; success clears; non-credential errors refund |
| R8 | Low | Re-auth TOTP replay within ±30 s | Per-user last accepted time step stored atomically; replay test |
| R9 | Low | Spoofable audit IP; client-supplied correlation id | IP only from configured single-value headers; correlation id generated server-side |
| R10 | Low | Invitation rate limit not atomic under concurrency | **Deferred** to the queue/rate-limit work (5d); low impact (bounded by actors with invite rights) |
| R11 | Low | `APP_ENV` defaulted in production | Required when `NODE_ENV=production` (build phase exempt); test |
| R12 | Low | Re-auth carried across organization switch | Switching organization clears `reauthAt` |

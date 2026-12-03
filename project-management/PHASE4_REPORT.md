# Phase 4 — Foundation Verification Report

| Field | Value |
|---|---|
| Phase | 4 — Foundation (complete, awaiting approval) |
| Date | 03-12-2026 |
| Commit | `a77c623` (foundation) + documentation commits |
| Authorized by | D-037…D-039 (`docs/decisions/PHASE3_DECISIONS.md`) |

## 1. What was built

| Area | Delivered | Requirements |
|---|---|---|
| Monorepo | pnpm 12.25.1 workspaces + Turborepo 2; `apps/web`, `apps/worker`, `packages/{config,logger,database,billing-math,shared-types}` | ADR-001, ADR-002 |
| Toolchain | TypeScript 6.0 (strict, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`), ESLint 9 (type-aware) + Next.js + jsx-a11y rules, Prettier, dependency-cruiser boundaries, secretlint | NFR-017, NFR-021, SEC-005 |
| Configuration | Zod-validated env with live-mode guards (meta-cloud needs `LIVE_SENDING_ENABLED`; razorpay-live only in production with flag; no mocks or synthetic pricing in production); errors never echo values | PLAT-003, PLAT-004, BR-024 |
| Logging | Pino JSON logger; redaction of secrets, message bodies, phone numbers and URL query strings in fields and messages | SEC-008, NFR-018 |
| Database | Mongoose connection (`strictQuery: throw`, `sanitizeFilter`), `withTxn` with bounded retries and capped jittered backoff, `trusted()` for code-built operator filters, in-memory **replica set** for tests, Atlas smoke script | ADR-003, BR-001 pattern, T27 |
| Money | Branded bigint `Paise`/`MicroPaise`/`Bps`, `formatINR` (en-IN lakh grouping), `ceilDiv` single rounding helper | ADR-010, NFR-019 |
| State machines | `defineStateMachine` with exhaustive transition checking | SM-001…009 (tables added in Phase 5) |
| Web | Next.js 16.4 App Router; health `live`/`ready`; baseline security headers (no `X-Powered-By`); fail-fast config at startup; accessible placeholder page with skip link, tokens, reduced-motion | NFR-018, SEC-003, NFR-009/010 |
| Worker | Config + logging + graceful shutdown coordinator (reverse order, timeout); BullMQ/ioredis connection helper (TLS for `rediss://`, `maxRetriesPerRequest: null`); Redis requirements check script | NFR-014, ADR-006 |
| CI | GitHub Actions workflow (install with frozen lockfile, audit, verify, Playwright) with a Redis service container | NFR-017, SEC-007 |
| Dev environment | `scripts/dev-env.ps1`: project-local pnpm shim, telemetry off, project-local browsers | D-037 |
| Agents | `.claude/agents/`: security-reviewer, billing-integrity-reviewer, test-runner (project-level only) | D-039 |

## 2. Verification executed (by the author, 03-12-2026, this machine)

| Check | Command | Result |
|---|---|---|
| Install | `pnpm install` | PASS: 512 packages; lockfile passes supply-chain policy; 3 allow-listed build scripts ran |
| Format | `pnpm format:check` | PASS |
| Lint | `pnpm lint` | PASS: 7/7 packages, 0 errors, 0 warnings |
| Type check | `pnpm typecheck` | PASS: 7/7 packages |
| Boundaries | `pnpm deps:check` | PASS: 0 violations (55 modules, 47 dependencies) |
| Secrets | `pnpm secrets:check` | PASS (after replacing a credential-shaped literal in a config test, which the scanner correctly flagged) |
| Unit + integration tests | `pnpm test` (inside `pnpm verify`) | PASS: 39 tests in 8 files (shared-types 5, config 6, logger 4, billing-math 11, database 5, worker 6, web 2) |
| Database integration | part of the above | PASS on an in-memory MongoDB 8.2.6 replica set: commit, rollback, duplicate idempotency key rolls back, 50 concurrent debits never overdraw (33 succeed), `sanitizeFilter` neutralises injected operators |
| Build | `pnpm build` | PASS: Next.js production build; worker type-check build |
| Full pipeline | `pnpm verify --force` | PASS (exit 0) |
| E2E | `pnpm --filter @spectra/web test:e2e` | PASS: 10/10 (desktop and 360 px): brand + test-mode notice, axe WCAG 2.2 A/AA no serious/critical violations, no horizontal scroll, skip link first, health endpoints, security headers. Run before the final two commits (cross-spawn override, `trusted` typing) — re-run by the independent check below |
| Worker boot | `tsx src/main.ts` | PASS: starts with JSON logs and stays up; invalid config exits 1 with "LIVE_SENDING_ENABLED: Invalid option…" and no values |
| Dependency audit | `pnpm audit --audit-level high` | PASS after fix: initially 1 critical (cross-spawn GHSA-ghv9-86vm-4v8m via ESLint tooling) → override to 7.1.2 → "No known vulnerabilities found" |
| Atlas transaction smoke | `pnpm --filter @spectra/database smoke:atlas` | **NOT EXECUTED**: no `MONGODB_URI` provided yet (D-038) |
| Redis requirements | `pnpm --filter @spectra/worker redis:check` | **NOT EXECUTED**: no `REDIS_URL` provided yet (D-038) |
| CI workflow | `.github/workflows/ci.yml` | **NOT EXECUTED**: no remote repository (push needs approval) |

## 3. Independent verification

Executed 03-12-2026 by an independent test-runner subagent on a **fresh local clone** of commit `a77c623` (scratch folder, deleted afterwards; MongoDB and Chromium binaries reused from the project cache to avoid re-downloads).

| Step | Command | Exit | Result | Status |
|---|---|---|---|---|
| Install | `pnpm install --frozen-lockfile` | 0 | 518 packages, lockfile up to date, MongoDB binary found | PASS |
| Verify | `pnpm verify` | 0 | lint/typecheck 7/7, boundaries, secrets, 39 tests passed / 0 failed (8 files), build 2/2 | PASS |
| Audit | `pnpm audit --audit-level high` | 0 | No known vulnerabilities | PASS |
| E2E | `pnpm --filter @spectra/web test:e2e` | 1 | Failed **before Playwright started**: pnpm 12 could not write its task-run-state file because the scratch path exceeded the Windows 260-character limit | FAIL (environmental) |
| E2E (direct) | `pnpm exec playwright test` in `apps/web` | 0 | 10 passed, 0 failed (desktop + 360 px) | PASS |
| Atlas / Redis checks | via `pnpm --filter` | 1 | Same path-length error | FAIL (environmental) |
| Atlas / Redis checks (direct) | `pnpm exec tsx …` | 2 | "NOT EXECUTED: MONGODB_URI/REDIS_URL is not set" | NOT EXECUTED (expected) |
| Leakage | `git status --short` after all runs | — | 0 modified/untracked files; all outputs git-ignored | PASS |

Finding: `pnpm --filter` fails in very deep Windows paths (> 260 characters for pnpm's state files). The project's own location works (all commands ran there). Mitigation: keep checkouts at short paths, or enable Windows long-path support (a system setting; only with your approval). Recorded as risk R24.

## 4. Deviations, findings and decisions taken during Phase 4

| # | Item | Decision / action |
|---|---|---|
| 1 | TypeScript 7.0 is current but typescript-eslint supports < 6.1 | Use TypeScript 6.0.3 |
| 2 | ESLint 10 is current, but Next.js's ESLint plugins only support ESLint ≤ 9; ESLint 9 is out of upstream support | Stay on ESLint 9.39.5 (dev tooling only); risk R21 |
| 3 | Several dependencies were published the same day (next 16.5.0, mongoose 9.13.2, bullmq 6.7.11, ioredis 6.1.1) | 7-day `minimumReleaseAge`; resolved to next 16.4.6, mongoose 9.13.1, bullmq 6.7.10, ioredis 5.11.1 |
| 4 | Critical advisory in cross-spawn (via ESLint) fixed only in a 5-day-old release | Narrow exemption + override to 7.1.x, documented in `pnpm-workspace.yaml` and README |
| 5 | BullMQ 6 makes ioredis an optional peer and removed `queue.client` | ioredis 5 added explicitly; health check uses ioredis directly (R23) |
| 6 | pnpm blocks install scripts | Allow-list: esbuild, mongodb-memory-server, msgpackr-extract only |
| 7 | Turborepo needs pnpm on PATH; global `corepack enable` would change the Node installation | Project-local shim via `corepack enable --install-directory .tools\bin` (git-ignored) |
| 8 | Turborepo telemetry is on by default | Disabled via environment in `dev-env.ps1` (also Next.js). The first Turborepo invocation ran before this was set; it failed early, but one anonymous usage event **may** have been sent. No project data is included in Turborepo telemetry per its notice; recorded for transparency |
| 9 | A test run downloaded the MongoDB binary into the user-level cache (`%USERPROFILE%\.cache\mongodb-binaries`) | Deleted that copy (created by this session); test config now pins `MONGOMS_DOWNLOAD_DIR` to the project cache; verified no user-level copy after re-run |
| 10 | `sanitizeFilter` blocks code-built operators | Kept for injection defence; `trusted()` helper for code-built filters + test proving untrusted operators are neutralised |
| 11 | ADR-004 Better Auth spike (argon2id hooks, cookie cache, Mongo adapter) | **Not done in Phase 4**; scheduled as the first task of Phase 5 (AUTH module), before any auth code depends on it |
| 12 | pnpm's package store and Corepack's pnpm download live in user-level caches (`%LOCALAPPDATA%`) | Standard behaviour of the authorized tools; no global configuration was changed |

## 5. Readiness for Phase 5

Ready, pending your approval. Before or during early Phase 5 you can provide (in `.env.local`, never in chat if you prefer): Atlas Free URI, Upstash Redis URL, so the two NOT EXECUTED checks can run. Cloudinary and Razorpay test keys are needed only when those modules start.

Proposed Phase 5 order (UX_SPEC/GATE1 dependency order): ADR-004 auth spike → identity + tenancy + authz (with tenant guard and SEC-010 test harness) → contacts/consent → WhatsApp mock adapter → templates → wallet ledger/posting engine → campaigns → inbox → media → admin/reporting; each with its review agents and tests, stopping at agreed checkpoints.

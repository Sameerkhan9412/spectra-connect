# Spectra Connect

Multi-tenant WhatsApp messaging SaaS (working title; the product name is configurable). Status: **Phase 4 foundation**. Requirements, architecture and UX specifications live in [`docs/`](docs/); project state in [`project-management/PROJECT_STATE.md`](project-management/PROJECT_STATE.md).

## Repository layout

```
apps/web          Next.js (App Router): UI, route handlers, webhook ingress (later), health endpoints
apps/worker       Node worker (BullMQ queues arrive in Phase 5)
packages/config   Validated server configuration and live-mode guards (PLAT-003/004)
packages/logger   Structured JSON logging with redaction (SEC-008)
packages/database Mongoose connection, bounded-retry transactions, test replica set
packages/billing-math  Integer money types and formatting (ADR-010)
packages/shared-types  Error codes, state-machine helper
docs/             Requirements, architecture, ADRs, UX, reviews, decisions
```

## Prerequisites
- Node.js 24 (see `.nvmrc`). pnpm is provided by Corepack; nothing is installed globally.
- Windows PowerShell 5.1 or later. No Docker needed for development.

## First-time setup (PowerShell, repository root)

```powershell
. .\scripts\dev-env.ps1            # project-local pnpm shim, telemetry off, local Playwright browsers
pnpm install --frozen-lockfile     # also downloads the MongoDB test binary into node_modules/.cache
Copy-Item .env.example .env.local  # then fill in values you have (never commit .env.local)
pnpm --filter @spectra/web e2e:install   # Chromium for E2E tests, kept inside node_modules
```

Run `. .\scripts\dev-env.ps1` in every new PowerShell session before using `pnpm`.

## Everyday commands

| Command | What it does |
|---|---|
| `pnpm dev` | Runs web (http://localhost:3000) and worker in watch mode |
| `pnpm verify` | Format check, lint, type check, module boundaries, secret scan, unit + integration tests, build |
| `pnpm test` | Unit + integration tests (MongoDB tests use an in-memory replica set) |
| `pnpm --filter @spectra/web test:e2e` | Playwright smoke + accessibility tests against a production build |
| `pnpm audit --audit-level high` | Known-vulnerability check |
| `pnpm --filter @spectra/database smoke:atlas` | Transaction smoke test against your Atlas Free cluster (needs `MONGODB_URI`) |
| `pnpm --filter @spectra/worker redis:check` | Checks Redis version and `noeviction` policy (needs `REDIS_URL`) |

## Safety defaults
- All provider adapters default to **mocks**. Real WhatsApp sends and real payments are blocked by configuration unless explicitly enabled with documented approval (BR-024, PLAT-004).
- Supply chain: pnpm installs only versions published at least 7 days ago, install scripts are blocked except for an explicit allow-list, and CI runs `pnpm audit`.
- Secrets live only in git-ignored `.env.local`; `pnpm secrets:check` scans the repository.

## Supply-chain exceptions
- `cross-spawn` 7.1.x (critical advisory GHSA-ghv9-86vm-4v8m) is exempt from the 7-day rule and forced via `overrides` in `pnpm-workspace.yaml`.
- ESLint is on 9.39 (upstream support ended) because the Next.js ESLint config's plugins do not support ESLint 10 yet; dev tooling only.

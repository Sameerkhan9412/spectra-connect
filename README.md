# Spectra Connect

Multi-tenant WhatsApp messaging SaaS (working title; the product name is configurable). Status: **Phase 5 increment 5e** (core features in progress). Requirements, architecture and UX specifications live in [`docs/`](docs/); project state in [`project-management/PROJECT_STATE.md`](project-management/PROJECT_STATE.md).

## Repository layout

```
apps/web          Next.js (App Router): UI, route handlers, webhook ingress, health endpoints
apps/worker       Node worker: transactional outbox (webhooks, queued imports/exports, refunds) and recurring billing jobs
packages/config   Validated server configuration and live-mode guards (PLAT-003/004)
packages/logger   Structured JSON logging with redaction (SEC-008)
packages/database Mongoose connection, bounded-retry transactions, test replica set
packages/billing-math  Integer money, ledger posting engine, price/tax arithmetic (ADR-010)
packages/shared-types  Error codes, state-machine helper
packages/core     Tenancy, authorization, contacts, WhatsApp, templates, billing, outbox (domain modules)
packages/auth     Better Auth setup, lockout, re-authentication
packages/whatsapp Provider contract, Meta webhook security/parsing, deterministic mock provider
packages/payments Payments contract, Razorpay signatures/webhooks/test-mode adapter, mock provider
docs/             Requirements, architecture, ADRs, UX, reviews, decisions
```

## Prerequisites
- Node.js 24 (see `.nvmrc`). pnpm is provided by Corepack; nothing is installed globally.
- Windows PowerShell 5.1 or later. No Docker needed for development.

## First-time setup (PowerShell, repository root)

```powershell
. .\scripts\dev-env.ps1            # project-local pnpm shim, telemetry off, local Playwright browsers
pnpm install --frozen-lockfile     # also downloads the MongoDB test binary into node_modules/.cache
pnpm dev:secrets                   # creates git-ignored .env.local with random dev secrets (never overwrites)
# then add values you have, e.g. MONGODB_URI (see .env.example); never commit .env.local
pnpm --filter @spectra/web e2e:install   # Chromium for E2E tests, kept inside node_modules
```

Run `. .\scripts\dev-env.ps1` in every new PowerShell session before using `pnpm`.

## Everyday commands

| Command | What it does |
|---|---|
| `pnpm dev` | Runs web (http://localhost:3000) and worker in watch mode (both read the root `.env.local`) |
| `pnpm --filter @spectra/database dev:mongo` | Local MongoDB replica set for development (`--memory` for a throwaway one) |
| `pnpm verify` | Format check, lint, type check, module boundaries, secret scan, unit + integration tests, build |
| `pnpm test` | Unit + integration tests (MongoDB tests use an in-memory replica set) |
| `pnpm --filter @spectra/web test:e2e` | Playwright journeys + accessibility tests against a production build and the worker |
| `pnpm audit --audit-level high` | Known-vulnerability check |
| `pnpm --filter @spectra/database smoke:atlas` | Transaction smoke test against your Atlas Free cluster (needs `MONGODB_URI`) |
| `pnpm --filter @spectra/worker redis:check` | Checks Redis version and `noeviction` policy (needs `REDIS_URL`) |

## Safety defaults
- All provider adapters default to **mocks**. Real WhatsApp sends and real payments are blocked by configuration unless explicitly enabled with documented approval (BR-024, PLAT-004).
- Supply chain: pnpm installs only versions published at least 7 days ago, install scripts are blocked except for an explicit allow-list, and CI runs `pnpm audit`.
- Secrets live only in git-ignored `.env.local`; `pnpm secrets:check` scans the repository.
- Payments: the mock provider is the default and shows a clearly labelled simulated checkout. `razorpay-test` needs Razorpay **test** keys (`rzp_test_…`); live keys are refused unless `razorpay-live` is approved for production. Message prices in development are **synthetic** (labelled "Synthetic: dev/test only"); real prices are entered by a platform admin from the official rate card and are never hardcoded (D-006). The GST rate is a placeholder pending tax review.

## Supply-chain exceptions
- `cross-spawn` 7.1.x (critical advisory GHSA-ghv9-86vm-4v8m) is exempt from the 7-day rule and forced via `overrides` in `pnpm-workspace.yaml`.
- ESLint is on 9.39 (upstream support ended) because the Next.js ESLint config's plugins do not support ESLint 10 yet; dev tooling only.

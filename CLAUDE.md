# Spectra Connect — Claude Code instructions

Multi-tenant WhatsApp CPaaS SaaS (working title). The governing configuration and engineering framework is `Spectra_Connect_Master_Prompt.md`; read Parts A, A10 and B before acting.

## Working rules
- **Phase-wise mode.** Stop at every approval gate. Never advance a phase without explicit user approval, and record each approval in `project-management/PROJECT_STATE.md`.
- No live WhatsApp messages, real payments, paid services, public tunnels, production deployments, system-wide installs or destructive operations without explicit approval.
- Mock provider adapters and synthetic fixtures by default.
- Never hardcode provider prices or policies. Never commit secrets.
- Don't invent business facts. Mark unknowns as PLACEHOLDER, CONFIRM WITH CLIENT or NEEDS LEGAL REVIEW.

## On resume
1. Read `project-management/PROJECT_STATE.md` and `project-management/RISKS.md`.
2. Validate the recorded state against the actual files (and git, once initialized).
3. Continue only the authorized next action.

## Key documents
- Decisions (binding): `docs/decisions/PHASE0_DECISIONS.md`
- Requirements: `docs/requirements/PRD.md`, `SRS.md`, `PERMISSION_MATRIX.md`
- Traceability: `project-management/REQUIREMENTS_MATRIX.md`. This file is generated, so edit the SRS/PRD, then run `python -I scripts/gen_traceability.py` (it must report 0 errors).
- State: `project-management/PROJECT_STATE.md` · Risks: `project-management/RISKS.md`

## Requirement conventions
SRS requirement rows use the format `| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |`, with IDs like `BILL-011`. Never reuse or renumber IDs. Mark external provider facts [VERIFY] and legal items [NEEDS LEGAL REVIEW].

## Environment notes
Windows Server 2022 with PowerShell 5.1 (no `&&`). Node 24. Docker is not used for dev. MongoDB Atlas Free and Upstash Redis free are used for dev (D-012, D-030), with credentials only in git-ignored `.env.local`. Run Python with `-I`.

**Every PowerShell session:** run `. .\scripts\dev-env.ps1` first. It puts a project-local pnpm shim (Corepack, no global change) on PATH, disables Turborepo/Next.js telemetry and keeps Playwright browsers inside node_modules. Then use `pnpm verify` (all checks), `pnpm test`, `pnpm --filter @spectra/web test:e2e`. See README.md.

Code conventions: TypeScript strict; extensionless relative imports; money only as bigint paise via `@spectra/billing-math`; operator filters built in code wrapped with `trusted()` from `@spectra/database` (connections use `sanitizeFilter`); logs via `@spectra/logger` (redaction); never `console`. Project reviewer agents live in `.claude/agents/` (security-reviewer, billing-integrity-reviewer, test-runner).

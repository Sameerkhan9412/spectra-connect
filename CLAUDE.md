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
- Discovery: `docs/discovery/PHASE0_DISCOVERY_REPORT.md`
- State: `project-management/PROJECT_STATE.md`
- Risks: `project-management/RISKS.md`

## Environment notes
Windows Server 2022 with PowerShell 5.1 (no `&&`). Node 24. pnpm isn't enabled yet. The Docker daemon isn't running, and MongoDB and Redis aren't installed locally (see risk B1).

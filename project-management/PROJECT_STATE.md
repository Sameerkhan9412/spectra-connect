# Project State

| Field | Value |
|---|---|
| Project | Spectra Connect (working title) |
| Execution mode | Phase-wise (approval required at every gate) |
| Current phase | 0 — Discovery: **complete, awaiting user answers** |
| Next phase | 1 — Requirements (PRD/SRS) → Gate 1 |
| Last updated | 02-12-2026 |

## Stack (proposed unless marked required)
Next.js App Router + TypeScript (required: Next.js) · MongoDB replica set + Mongoose (required: MongoDB) · Cloudinary (required) · Redis + BullMQ · Auth: Auth.js proposed, **Better Auth evaluation recommended** · Razorpay (test mode only) · Meta WhatsApp Cloud API / authorized partner (mocked) · pnpm + Turborepo · Docker Compose · GitHub Actions.

## Implemented
- None (no application code; by design).

## Documents created
- `CLAUDE.md`: session instructions and pointers
- `docs/discovery/PHASE0_DISCOVERY_REPORT.md`: Phase 0 deliverable
- `project-management/PROJECT_STATE.md`: this file
- `project-management/RISKS.md`: risk register

## Blocked / pending decisions
- B1 local infrastructure option (Q8)
- B2 Meta access path and partner-managed billing eligibility (Q2)
- Business answers Q1–Q7, environment approvals Q9–Q10, technical approvals Q11–Q12 (see discovery report §9)

## Approvals log
| Date | Gate / item | Decision |
|---|---|---|
| — | — | none yet |

## Environment facts (verified 02-12-2026)
Windows Server 2022 Eval, 16 GB RAM · Node 24.22.1, npm 12.2.1, corepack 0.36.0 · pnpm not installed · Git 2.55.0, **folder not a git repo** · Docker CLI 29.8.2, daemon not reachable · WSL not installed · MongoDB/Redis not installed.

## Test results
- None executed (no code).

## Next action
Receive answers to discovery questions → start Phase 1 (PRD/SRS, requirements matrix, role matrix, NFR proposals) → stop at Gate 1.

# Project State

| Field | Value |
|---|---|
| Project | Spectra Connect (repo name `spectra-connect`, Spectra Technologies) |
| Execution mode | Phase-wise (approval required at every gate) |
| Current phase | 2 — Architecture: **complete, stopped at Gate 2 awaiting approval** |
| Next phase | 3 — UI/UX (only after Gate 2 approval) |
| Last updated | 02-12-2026 |

## Stack baseline (D-020; final choices at Gate 2)
Next.js App Router + TypeScript · MongoDB (Atlas free tier for dev, replica set) + Mongoose or justified alternative · Cloudinary · Redis (cloud, BullMQ-compatible, TBD) + BullMQ · React Flow · Tailwind + shadcn/ui · Node workers · Razorpay (test mode) · Meta WhatsApp Cloud API via adapter (mock default) · Zod · Vitest · Playwright · Docker (future Linux deploy) · GitHub Actions · pnpm + Turborepo (subject to review) · Auth: Auth.js vs Better Auth ADR at Gate 2.

## Implemented
- No application code (by design).

## Documents
| File | Purpose |
|---|---|
| `CLAUDE.md` | Session instructions |
| `docs/discovery/PHASE0_DISCOVERY_REPORT.md` | Phase 0 deliverable |
| `docs/decisions/PHASE0_DECISIONS.md` | User decisions D-001…D-021 |
| `docs/decisions/GATE1_DECISIONS.md` | Gate 1 decisions D-022…D-027 |
| `docs/requirements/PRD.md` | Product requirements, journeys, 59 stories |
| `docs/requirements/SRS.md` | 280 requirements, business rules, NFRs, failure scenarios, assumptions, unresolved decisions |
| `docs/requirements/PERMISSION_MATRIX.md` | Role × resource × action |
| `docs/requirements/GATE1_READINESS_REPORT.md` | Gate 1 report |
| `docs/reviews/PHASE1_REQUIREMENTS_REVIEW.md` | Independent review (25 findings) + re-review (NF-01…NF-11, CR-001) |
| `docs/architecture/` | Phase 2: HLD, LLD, DATA_MODEL, BILLING_DESIGN, SEQUENCES, THREAT_MODEL, API_DESIGN, api/openapi.yaml, PROVIDER_FACTS, adr/ADR-001…014 |
| `project-management/REQUIREMENTS_MATRIX.md` / `.csv` | Generated traceability (`python -I scripts/gen_traceability.py`) |
| `project-management/RISKS.md` | Risk register (16 risks) |

## Approvals log
| Date | Gate / item | Decision |
|---|---|---|
| 02-12-2026 | Phase 0 discovery | Accepted by user with decisions D-001…D-021 |
| 02-12-2026 | Local git init | Authorized and done (branch `main`; no remote) |
| 02-12-2026 | Phase 1 | Authorized; completed |
| 02-12-2026 | Gate 1 | **PASSED**: approved with proposed defaults (D-022…D-027, `docs/decisions/GATE1_DECISIONS.md`) |
| 02-12-2026 | Phase 2 | Authorized; completed |
| — | Gate 2 | Pending user review (`docs/architecture/GATE2_READINESS_REPORT.md`) |

## Blocked / open
- B2 / PG-1: partner-managed billing eligibility (production blocker)
- PG-2/PG-4: legal and tax review (production blocker)
- Gate 2 decisions pending: G2-1 billing mode / Meta partner path, G2-2 dev Redis provider, ADR approval (esp. ADR-004 Better Auth), U-21 proposal, user_preferences handling, CR-001/CR-002/CR-003 confirmation
- Re-check of the 20 architecture-review fixes: NOT EXECUTED (recommended before Gate 3)

## Environment facts (verified 02-12-2026)
Windows Server 2022 Eval, 16 GB RAM · Node 24.22.1, npm 12.2.1, corepack 0.36.0 · pnpm not yet enabled (authorized for Phase 4) · Git 2.55.0, repo initialized · Docker daemon not running (not required, D-012) · WSL/MongoDB/Redis not installed locally (cloud dev services per D-012) · Python 3.12 (tooling).

## Verification executed
- `python -I scripts/gen_traceability.py` → requirements=283 stories=59 errors=0 (02-12-2026, after CR-001/CR-002)
- Independent re-review of Phase 1 fixes executed 02-12-2026 (24 fixed, 1 partial, 11 new findings, applied as CR-001)
- Provider facts verified 02-12-2026 by a research subagent from official docs (`docs/architecture/PROVIDER_FACTS.md`)
- `api/openapi.yaml` parses as YAML (not yet validated against the OpenAPI 3.1 schema)
- Independent architecture review executed 02-12-2026: verdict 'Ready for Gate 2 after fixes', 20 findings, all applied (`docs/reviews/PHASE2_ARCHITECTURE_REVIEW.md`)
- No application tests exist yet.

## Next action
User reviews Gate 2 → on approval, start Phase 3 (UI/UX specification) and stop at the Phase 3 approval checkpoint. No implementation before Gate 3.

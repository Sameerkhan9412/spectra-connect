# Project State

| Field | Value |
|---|---|
| Project | Spectra Connect (repo name `spectra-connect`, Spectra Technologies) |
| Execution mode | Phase-wise (approval required at every gate) |
| Current phase | 6 — Integrations. 6a–6d approved. **6e (Cloudinary) conditionally approved; its close-out is done (D-081). 6f (Resend, D-082) authorized and IN PROGRESS: adapter and facts written, configuration and wiring not done; no live email until the owner approves recipients. Stop before 6g** |
| Next step | 6f: wire `EMAIL=resend` (config gates, runtime, worker), give the owner Resend setup steps, DNS records and environment variables; stop before sending any live email |
| Last updated | 09-12-2026 |

## Stack baseline (D-020; final choices at Gate 2)
Next.js App Router + TypeScript · MongoDB (Atlas free tier for dev, replica set) + Mongoose or justified alternative · Cloudinary · Redis (cloud, BullMQ-compatible, TBD) + BullMQ · React Flow · Tailwind + shadcn/ui · Node workers · Razorpay (test mode) · Meta WhatsApp Cloud API via adapter (mock default) · Zod · Vitest · Playwright · Docker (future Linux deploy) · GitHub Actions · pnpm + Turborepo (subject to review) · Auth: Auth.js vs Better Auth ADR at Gate 2.

**Updated 04-12-2026:** email provider **Resend** (D-067); **no Amazon/AWS products** (SES, S3, EC2, RDS, Lambda, SQS, CloudFront or other AWS-managed services; D-068); Cloudinary remains the mandatory media store.

## Implemented
- Phase 4 foundation (commit `a77c623`): monorepo, config/live-mode guards, redacting logger, bounded-retry transactions on a replica set, money types, state-machine helper, web and worker skeletons, health endpoints, security headers, CI workflow, reviewer agents. No business features yet.

## Documents
| File | Purpose |
|---|---|
| `CLAUDE.md` | Session instructions |
| `docs/discovery/PHASE0_DISCOVERY_REPORT.md` | Phase 0 deliverable |
| `docs/decisions/PHASE0_DECISIONS.md` | User decisions D-001…D-021 |
| `docs/decisions/GATE1_DECISIONS.md` | Gate 1 decisions D-022…D-027 + change control CR-001…003 |
| `docs/decisions/GATE2_DECISIONS.md` | Gate 2 decisions D-028…D-034 |
| `docs/requirements/PRD.md` | Product requirements, journeys, 59 stories |
| `docs/requirements/SRS.md` | 280 requirements, business rules, NFRs, failure scenarios, assumptions, unresolved decisions |
| `docs/requirements/PERMISSION_MATRIX.md` | Role × resource × action |
| `docs/requirements/GATE1_READINESS_REPORT.md` | Gate 1 report |
| `docs/reviews/PHASE1_REQUIREMENTS_REVIEW.md` | Independent review (25 findings) + re-review (NF-01…NF-11, CR-001) |
| `README.md` | Developer setup and commands |
| `project-management/PHASE4_REPORT.md` | Phase 4 verification report |
| `project-management/PHASE5A_REPORT.md` | Phase 5a checkpoint report |
| `docs/reviews/PHASE5A_SECURITY_REVIEW.md` | 5a security review (19 findings) |
| `project-management/PHASE5B_REPORT.md` / `PHASE5C_REPORT.md` | 5b and 5c checkpoint reports |
| `docs/reviews/PHASE5B_SECURITY_REVIEW.md` / `PHASE5C_SECURITY_REVIEW.md` / `PHASE5D_SECURITY_REVIEW.md` | 5b (R1–R12), 5c (C5c-01…12) and 5d (5d-01…15) security reviews |
| `project-management/PHASE5D_REPORT.md` | 5d checkpoint report |
| `project-management/PHASE6_PLAN.md` | Phase 6 (integrations) plan: increments, decisions, owner inputs |
| `docs/decisions/PHASE6_DECISIONS.md` | Phase 6 decisions D-053…D-063 (P6-1…P6-7, services, credentials, testing) |
| `project-management/PHASE6A_REPORT.md` / `docs/reviews/PHASE6A_REVIEWS.md` | 6a checkpoint report and review record (6a-S01…S10, 6a-B01…B08, 6a-E01…E02) |
| `docs/runbooks/DEV_INFRASTRUCTURE_SETUP.md` | 6c owner guide: Atlas M0 (non-AWS) setup, network access, env files, connection checks (Redis sections cancelled by D-074) |
| `docs/runbooks/UNCERTAIN_SENDS.md` | Uncertain message outcomes: escalation and admin release/charge procedure (D-070, CR-009) |
| `docs/architecture/adr/ADR-015-mongodb-only-queues-and-limits.md` | MongoDB-only jobs, shared limits and realtime (D-074) |
| `docs/reviews/PHASE6C_REVIEWS.md`, `project-management/PHASE6C_REPORT.md` | 6c review record and completion report |
| `docs/runbooks/MFA_RECOVERY.md` | Owner two-factor recovery procedure and separate emergency procedure (provisional) |
| `docs/architecture/PHASE6A_EVALUATIONS.md` | Email provider shortlist and malware scanner evaluation (research only) |
| `project-management/PHASE5I_REPORT.md` / `docs/reviews/PHASE5I_REVIEWS.md` | 5i checkpoint report and review record |
| `project-management/PHASE5H_REPORT.md` / `docs/reviews/PHASE5H_REVIEWS.md` | 5h checkpoint report and review record (5h-S01…S12, 5h-B01…B07) |
| `project-management/PHASE5G_REPORT.md` / `docs/reviews/PHASE5G_REVIEWS.md` | 5g checkpoint report and review record (5g-S01…S11, 5g-B01…B10) |
| `project-management/PHASE5F_REPORT.md` / `docs/reviews/PHASE5F_REVIEWS.md` | 5f checkpoint report and review record (5f-S01…S12, 5f-B01…B13) |
| `project-management/PHASE5E_REPORT.md` / `docs/reviews/PHASE5E_REVIEWS.md` | 5e checkpoint report and review record (5e-S01…S09, 5e-B01…B15) |
| `docs/decisions/PHASE4_DECISIONS.md` | Phase 4 decisions D-040…D-043 (increment plan 5a–5i) |
| `docs/decisions/PHASE3_DECISIONS.md` | Phase 3 / Gate 3 decisions D-035…D-039 |
| `docs/ux/` | Phase 3: UX_SPEC, DESIGN_SYSTEM, WIREFRAMES, ACCESSIBILITY_PLAN, PHASE3_READINESS_REPORT |
| `docs/reviews/PHASE3_UX_REVIEW.md` | Independent UX review (16 findings, applied) |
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
| 02-12-2026 | Gate 2 | **PASSED**: approved with proposed defaults (D-028…D-034, `docs/decisions/GATE2_DECISIONS.md`) |
| 02-12-2026 | Phase 3 | Authorized; completed |
| 02-12-2026 | Phase 3 checkpoint | **Approved** with proposed defaults; CR-004, CR-005 confirmed (D-035…D-039, `docs/decisions/PHASE3_DECISIONS.md`) |
| 02-12-2026 | Gate 3 (implementation readiness) | Passed with proposed defaults: project-local installs, dev secrets supplied by owner later, project agents (D-037…D-039) |
| 03-12-2026 | Phase 4 | Completed and **approved** (D-040…D-043, `docs/decisions/PHASE4_DECISIONS.md`) |
| 03-12-2026 | Phase 5a | Completed and **approved** (D-044) |
| 03-12-2026 | CR-006 | Platform UI theme (owner request) implemented |
| 03-12-2026 | Phase 5b | Completed and **approved** (D-045); security review findings handled in 5c |
| 03-12-2026 | Phase 5c | Authorized; completed (commits `a696419`, `c27bf9b`); security review 12 findings, all fixed; **approved** (D-046) |
| 03-12-2026 | Phase 5d | Authorized (D-046); completed (commits `3ec872a`, `e21a25f`, `bfc243b`, `5ad4f50`); security review 15 findings, all addressed; **approved** with proposed defaults (D-047) |
| 03-12-2026 | Phase 5e | Authorized (D-047); completed (commits `8cd8ef8`, `eeef78a`, `1c6ffea`, `913d0ee`); security review 9 and billing-integrity review 15 findings, all addressed or deferred with reasons; **approved** with proposed defaults (D-048) |
| 03-12-2026 | Phase 5f | Authorized (D-048); completed (commits `4cc8ef1`, `dcf9f6a`, `a7a3055`); security review 12 and billing-integrity review 13 findings, all fixed, accepted or deferred with reasons; **approved** with proposed defaults (D-049) |
| 03-12-2026 | Phase 5g | Authorized (D-049); completed (commits `cabbfd0`, `ec5ec2b`, `15be6fa`); security review 11 and billing-integrity review 10 findings, fixed or deferred with reasons; **approved** with proposed defaults (D-050) |
| 03-12-2026 | Phase 5h | Authorized (D-050); completed (commits `bb758b3`, `912066c`); security review 12 and billing-integrity review 7 findings, fixed, accepted or deferred with reasons; **approved** with proposed defaults (D-051) |
| 03-12-2026 | Phase 5i | Authorized (D-051); completed (commits `55c1ab5`, `59e36a0`); two security and two billing-integrity reviews, findings fixed, accepted or deferred with reasons; **approved** with proposed defaults (D-052) |
| 03-12-2026 | Phase 5 | **Closed** (D-052) |
| 03-12-2026 | Phase 6 | Planning authorized (D-052); plan **approved with restrictions** (D-053…D-063): order 6a→6g, no tunnels or public endpoints, live calls only in 6g with approval, stop after each increment |
| 03-12-2026 | Phase 6a | Started under D-053…D-063; completed (commit `f2cb989` and the fix commit); security and billing-integrity reviews, findings fixed or deferred with reasons; **awaiting approval** before 6b |
| 04-12-2026 | Phase 6a | **Approved** with instructions: recovery runbook owner and evidence retention (D-064); configurable limits with escalation (D-065); price change notice (D-066); Resend for email (D-067); no Amazon/AWS products (D-068). Follow-up implemented (commit `e936e98`) |
| 04-12-2026 | Phase 6b | Authorized (D-069: Cloud API adapter, mocked requests only, local commits, no push); completed (commits `9c452c4` and the review-fix commit); security and billing-integrity reviews, findings fixed, deferred or accepted with reasons; CR-008 recorded; **awaiting approval** before 6c |
| 04-12-2026 | Phase 6b approval, 6c authorization | **6b approved** (D-070; open items kept in RISKS R11, R38, R40, R42–R44). **6c authorized** (D-071): Atlas + BullMQ-compatible Redis, free tiers, synthetic data, owner enters credentials. Proposed services D-072 (Atlas M0 on Google Cloud/Azure; Upstash on Google Cloud, since Redis Cloud free has no TLS) |
| 04-12-2026 | 6c Redis provider | **Upstash approved** (D-073) subject to TLS and BullMQ checks; Google Cloud only; eviction off; separate dev/test key prefixes; no FLUSHALL/FLUSHDB; quotas monitored; workers stopped after tests; MongoDB authoritative. Waiting for owner-entered credentials and check output |
| 04-12-2026 | Redis dropped | **No Redis anywhere** (D-074): MongoDB-only queues, rate limits and realtime; 6c re-scoped. Owner being guided through Atlas setup |
| 04-12-2026 | Atlas connection | Owner's own connection string accepted (D-075, R48). Atlas M0 on GCP Mumbai, MongoDB 8.0. Both connection checks PASS (TLS, replica set, transactions, unique index, validation); least privilege WARN (accepted). 6c implementation started |
| 04-12-2026 | Phase 6c | Completed: Atlas as the real database, MongoDB-only queues and shared limits (ADR-015), uncertain-send escalation and admin decisions (CR-009), media checksum record. Atlas run 200 passed / 0 failed / 1 skipped (outage test); local `pnpm verify` 346 passed; E2E 46/18 skipped; audit clean. Security and billing-integrity reviews: 1 High and 6 Medium fixed; R49, R50 added. **Awaiting approval** before 6d |
| 04-12-2026 | Phase 6c approval, 6d start | **6c approved** (D-076). **6d started**: Razorpay test mode only, no tunnel, owner-entered keys; 6c-S09 and the held-funds notice remain open owner questions |
| 04-12-2026 | 6d offline part | Done and committed locally: refund idempotency header (verified against Razorpay docs), refund sweeper for no-tunnel completion, nonce CSP with Razorpay allow-list (5e-S09), key check script, opt-in test-mode suite, owner runbook. Waiting for owner-entered test keys |
| 08-12-2026 | 6d conditional approval; follow-up; 6e authorization (D-078, D-079) | Owner approved 6d on condition that the financial remediation is done first; authorized 6e after it passes verification and review; stop after 6e before 6f |
| 05-12-2026 | 6d test-mode session and close-out (D-077) | Real Razorpay test-mode checkout, failed payment, delayed payment on an expired order and refund all reconciled with Razorpay. Reviews: 0 Critical/High; Medium 6d-B01/B02/S01 fixed, 6d-B03 partly (R51); Low fixed or accepted (R52–R54). Synthetic accounts deactivated; app stopped. Report `PHASE6D_REPORT.md`; reviews `docs/reviews/PHASE6D_REVIEWS.md`. Committed locally; not pushed |

## Blocked / open
- B2 / PG-1: partner-managed billing eligibility (production blocker)
- PG-2/PG-4: legal and tax review (production blocker)
- Re-checks of CR-004 edits and of the 16 UX fixes: NOT EXECUTED (recommended before Gate 3)
- Tax wording on estimates/receipts: NEEDS LEGAL REVIEW (U-02)

## Environment facts (verified 02-12-2026)
Windows Server 2022 Eval, 16 GB RAM · Node 24.22.1, npm 12.2.1, corepack 0.36.0 · pnpm 12.25.1 via project-local Corepack shim (`scripts/dev-env.ps1`) · Git 2.55.0, repo initialized · Docker daemon not running (not required, D-012) · WSL/MongoDB/Redis not installed locally (cloud dev services per D-012) · Python 3.12 (tooling).

## Verification executed
- `python -I scripts/gen_traceability.py` → requirements=283 stories=59 errors=0 (02-12-2026, after CR-001/CR-002)
- Independent re-review of Phase 1 fixes executed 02-12-2026 (24 fixed, 1 partial, 11 new findings, applied as CR-001)
- Provider facts verified 02-12-2026 by a research subagent from official docs (`docs/architecture/PROVIDER_FACTS.md`)
- `api/openapi.yaml` parses as YAML (not yet validated against the OpenAPI 3.1 schema)
- Re-check of architecture fixes executed 02-12-2026 (15 fixed, 8 new findings → CR-004)
- Independent UX review executed 02-12-2026 (16 findings, applied)
- Independent architecture review executed 02-12-2026: verdict 'Ready for Gate 2 after fixes', 20 findings, all applied (`docs/reviews/PHASE2_ARCHITECTURE_REVIEW.md`)
- Phase 6c (04-12-2026): `pnpm test:atlas` on the real Atlas M0 cluster: database 13, core 173 (+1 skipped: outage test, not run on the shared cluster), auth 14, all passed. `pnpm verify` PASS (346 tests), E2E 46 passed / 18 skipped, `pnpm audit` clean, traceability 284 requirements 0 errors. Atlas checks PASS (latency median 22 ms). See `project-management/PHASE6C_REPORT.md`
- Phase 6b (04-12-2026): `pnpm verify` PASS (318 tests), E2E and audit: see `project-management/PHASE6B_REPORT.md`, traceability 284 requirements 0 errors. **Mocked HTTP only**; no request reached Meta
- Phase 6a (03-12-2026): `pnpm verify` PASS (291 tests), E2E 46 passed / 18 skipped (two full runs), `pnpm audit` clean, traceability 0 errors. All mocked/local; no real external service used
- Phase 4: `pnpm verify` PASS (39 tests), E2E 10/10 PASS, audit clean; Atlas/Redis checks NOT EXECUTED (no credentials); CI NOT EXECUTED (no remote). Details: `project-management/PHASE4_REPORT.md`

- 6d follow-up (08-12-2026): `pnpm verify` PASS (core 193 tests), `pnpm test:atlas` and `pnpm test:razorpay` (real Razorpay **test mode**) passed after the review fixes (see PHASE6D_REPORT.md), E2E 49 passed / 19 skipped, `pnpm audit` clean, traceability 289 requirements 0 errors. Two independent reviews; all mandatory findings fixed. R53 over-7-day test is a **simulation**; the real one is NOT EXECUTED.

- Phase 6e (09-12-2026): `pnpm verify` PASS, `pnpm test:cloudinary` PASS against the real free Cloudinary account (adapter 5, application 4; synthetic files, simulated scanner), `pnpm test:atlas` PASS, E2E 49 passed / 19 skipped, audit clean. MP4 video, real malware scanning and UI upload NOT EXECUTED.

- 6e close-out (09-12-2026): `pnpm verify` PASS, live Cloudinary suites and real-browser suite PASS, default E2E 49 passed, security review fixed. `pnpm test:atlas` core had 2 failures (one flaky on re-run, one intermittent contacts quota test, code not touched); see PHASE6E_REPORT.md.

## Next action
Finish 6f (Resend) up to, not including, live sending; then stop before 6g. Do not send email to anyone until the owner approves the recipients.

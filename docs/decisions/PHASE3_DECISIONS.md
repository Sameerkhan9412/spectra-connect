# Phase 3 Decisions (UI/UX approval and Gate 3 readiness)

| Field | Value |
|---|---|
| Date | 02-12-2026 |
| Decision maker | Project owner (user) |
| Source | User message: "Phase 3 approved with proposed defaults, proceed to Phase 4" |

| ID | Decision | Affects |
|---|---|---|
| D-035 | Phase 3 UI/UX specification approved (UX_SPEC, DESIGN_SYSTEM, WIREFRAMES, ACCESSIBILITY_PLAN) | `docs/ux/` |
| D-036 | CR-004 (eager re-pricing; erasure timing: immediate in contact record/UI, full propagation within 24 h provisional) and CR-005 (MSG-009 permission row) confirmed | SRS, PERMISSION_MATRIX, BILLING_DESIGN |
| D-037 | Phase 4 authorized. Proposed defaults for Gate 3 readiness: project-local dependency installs from the npm registry (incl. Playwright browsers and the MongoDB test binary, kept inside the project); pnpm run through Corepack without changing global configuration (`corepack pnpm`), per D-015 | Phase 4 |
| D-038 | Development accounts and secrets (Atlas, Upstash, Cloudinary, Razorpay test keys) are supplied by the project owner when ready and stored only in git-ignored `.env.local`; until then Phase 4 uses mock adapters and the in-memory replica set, and checks needing real services are reported NOT EXECUTED | Phase 4 verification |
| D-039 | Project-level `.claude` reviewer agents (security, billing-integrity, test-runner) may be created in the repository per D-018; no user-level/global Claude configuration is changed | `.claude/agents/` |

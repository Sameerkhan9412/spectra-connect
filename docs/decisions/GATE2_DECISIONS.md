# Gate 2 Decisions

| Field | Value |
|---|---|
| Date | 02-12-2026 |
| Decision maker | Project owner (user) |
| Source | User message: "Gate 2 approved with proposed defaults, proceed to Phase 3" |
| Effect | Gate 2 PASSED. Phase 3 (UI/UX) authorized. Items below follow the proposals in `docs/architecture/GATE2_READINESS_REPORT.md` §4 and can change through change control |

| ID | Decision | Affects |
|---|---|---|
| D-028 | Gate 2 approved; Phase 3 authorized (stop at the Phase 3 approval checkpoint) | — |
| D-029 | G2-1: build the `managed` billing mode (wallet charges provider cost + markup) as the target; `direct` mode remains supported by the design; the Meta partner path (Solution Partner or partnership) stays an open business decision and production blocker (B2/PG-1) | BILLING_DESIGN §11, RISKS B2 |
| D-030 | G2-2: development Redis = Upstash free tier with tuned BullMQ polling, only the needed queues running, and a quota alert at 70%; escalate to a local install or a paid plan only with a new approval | ADR-006 |
| D-031 | ADR-001…ADR-014 accepted, including ADR-004 Better Auth (own tenancy/authz), ADR-005 SSE, ADR-008 ClamAV (mock in dev), ADR-009 per-period Razorpay Orders | `docs/architecture/adr/` |
| D-032 | U-21: reserve at the template's current provider category price, no buffer; reclassification via TPL-008 and BR-025 | SRS U-21, BILLING_DESIGN §3.3 |
| D-033 | Meta `user_preferences`: stop → marketing scope opted out; resume recorded as evidence, no automatic re-opt-in | CRM-009 |
| D-034 | CR-001, CR-002 and CR-003 confirmed | SRS, PRD, PERMISSION_MATRIX |

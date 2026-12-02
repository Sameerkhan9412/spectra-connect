# Gate 1 — Requirements Readiness Report

| Field | Value |
|---|---|
| Project | Spectra Connect |
| Phase | 1 — Requirements Engineering (complete, awaiting approval) |
| Date | 02-12-2026 |
| Recommendation | **Approve Gate 1** (conditional items below are for Phase 2 or production, not blockers for architecture work) |

## 1. Deliverables (as requested in the Phase 1 authorization)

| # | Deliverable | Location | Status |
|---|---|---|---|
| 1 | PRD | `docs/requirements/PRD.md` | Done |
| 2 | SRS | `docs/requirements/SRS.md` | Done |
| 3 | Functional requirements with IDs | SRS §3 (AUTH, TEN, WA, MSG, CRM, TPL, CAM, INBOX, BILL/INV, MEDIA, REPORT, ADMIN, AUDIT, NOTIF, PLAT, AUTO, API, OTP, HOOK, SM) | Done |
| 4 | Non-functional requirements | SRS §9 (NFR-001…022) | Done |
| 5 | User stories and acceptance criteria | PRD §9 (59 stories); per-requirement criteria in SRS | Done |
| 6 | Role and permission matrix | `docs/requirements/PERMISSION_MATRIX.md` | Done |
| 7 | Business rules | SRS §4 (BR-001…029) + §4.1 send-eligibility table | Done |
| 8 | Traceability matrix | `project-management/REQUIREMENTS_MATRIX.md` + `.csv` (generated, 0 cross-reference errors) | Done |
| 9 | Release 1 / 2 scope | PRD §5; Rel column on every requirement | Done |
| 10 | User journeys and workflows | PRD §7 (J1–J12), SRS §3.16 state machines | Done |
| 11 | Subscription and credit requirements | SRS §3.9, §5 | Done |
| 12 | WhatsApp integration requirements | SRS §3.3, §3.4, §6 | Done |
| 13 | Cloudinary media requirements | SRS §3.10, §7 | Done |
| 14 | Security and privacy requirements | SRS §8 (SEC-001…013, PRIV-001…008) | Done |
| 15 | Failure scenarios and edge cases | SRS §10 (FS-01…FS-52) | Done |
| 16 | Updated risk register | `project-management/RISKS.md` (16 risks) | Done |
| 17 | Measurable performance and reliability targets | SRS §9 (proposed) | Done, needs your approval |
| 18 | Assumptions and unresolved decisions | SRS §12 (A-01…12, U-01…24) | Done |
| 19 | Gate 1 readiness report | This file | Done |

**Totals:** 280 requirements (R1: 228 Must, 17 Should, 1 Could · R2: 31 Must, 2 Should, 1 Could), 59 user stories, 52 failure scenarios, 9 QA-matrix requirements.

## 2. Gate 1 checks (master prompt §41)

| Check | Status | Evidence / note |
|---|---|---|
| Objective defined | PASS | PRD §1–3, D-001 |
| Scope defined (in, out, future, release split) | PASS | PRD §5, D-010 |
| Critical requirements identified with IDs | PASS | 280 IDs, generated matrix |
| Acceptance criteria present and testable | PASS | Every SRS row has a criterion and verification levels; numeric defaults added after review (RV-24) |
| Risks identified | PASS | RISKS.md (2 Critical: B2, R12) |
| Traceability | PASS | `scripts/gen_traceability.py`: 280 requirements, 59 stories, 0 errors |
| Independent review | PASS (with caveat) | 25 findings by an independent reviewer, all applied (`docs/reviews/PHASE1_REQUIREMENTS_REVIEW.md`). Re-review of the fixes: **NOT EXECUTED** (recommended at the start of Phase 2) |
| External provider facts verified | NOT EXECUTED | Deferred to Gate 2 by design; every dependency is marked [VERIFY] and listed in SRS §13 |
| Legal / tax review | BLOCKED (for production only) | GST, RBI PPI, DPDP, retention and refund policy need qualified review (PG-2, PG-4); this does not block Phase 2 |
| Managed-billing eligibility | BLOCKED (for production only) | B2 / PG-1; the architecture remains adapter-agnostic |

## 3. Decisions needed from you at Gate 1

These are proposed defaults. Approving Gate 1 approves them as **provisional**, and they can be changed later through change control.

1. **Performance and reliability targets** (SRS §9), including: 99.5% availability; dashboard p95 ≤ 400/800 ms; webhook acknowledgment p95 ≤ 500 ms; inbox ≤ 3 s; 10k campaign ≤ 10 min on the mock provider; production RPO ≤ 1 h and RTO ≤ 4 h (requires a paid backup tier later).
2. **Send-eligibility policy** (BR-007, §4.1, U-23): an opt-out blocks marketing **and** utility templates; authentication only when the contact requested it.
3. **Role-grant rule** (TEN-004): admins may grant only marketer and support_agent. Only owners grant admin, billing_manager and developer.
4. **Retention defaults** (SRS §11, U-11), e.g. message bodies for 12 months and the ledger for 8 years (statutory period to be confirmed).
5. **Smaller defaults:** marketer contact export off unless the owner enables it (U-19); STOP/UNSUBSCRIBE/START keywords (U-20); auto-cancel of paused campaigns after 14 days (U-24); 7-day past-due grace (U-05); reconciliation window of 72 h; low-balance default of ₹200.

## 4. Observations and recommendations
- **Release 1 is large** (228 Must requirements) for a one-person team (risk R4). Phase 5 will follow strict dependency order: tenancy/auth → contacts/consent → WhatsApp mock → templates → wallet ledger → campaigns → inbox → media → admin/reporting. If needed, Should items (TEN-010/011, CAM-004/013/016, INBOX-006/007/010, NOTIF-002, PRIV-005, PLAT-005) can slip to R1.1 without breaking invariants.
- **Load-test realism:** free tiers cannot validate NFR-002…007 (R9). A short-lived, cost-estimated load-test environment will be proposed before Phase 8.

## 5. What happens after approval
Phase 2 (Architecture) will deliver:
- HLD and LLD
- data model with indexes and transaction boundaries
- API contracts (OpenAPI draft)
- billing invariants design
- sequence diagrams (onboarding, campaign, inbound webhook, OTP, media, payment)
- STRIDE threat model
- ADRs: auth library, realtime transport, Redis provider, email provider, malware scanner, Razorpay subscriptions approach, pnpm/Turborepo
- verification of the SRS §13 provider facts against official documentation, with retrieval dates

Phase 2 stops at Gate 2. No implementation, accounts, paid services or tunnels.

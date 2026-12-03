# Gate 2 — Architecture Readiness Report

| Field | Value |
|---|---|
| Project | Spectra Connect |
| Phase | 2 — Architecture: **Gate 2 PASSED 02-12-2026** (D-028…D-034, `docs/decisions/GATE2_DECISIONS.md`) |
| Date | 02-12-2026 |
| Recommendation | **Approve Gate 2** with the decisions in §4. The independent review verdict was 'Ready for Gate 2 after fixes'; all 20 findings are applied (re-check of those fixes not yet executed) |

## 1. Deliverables

| # | Deliverable | Location | Status |
|---|---|---|---|
| 1 | Independent re-review of Phase 1 fixes | `docs/reviews/PHASE1_REQUIREMENTS_REVIEW.md` | Done: 24 fixed, 1 partial, 11 new findings applied as CR-001 |
| 2 | Provider fact verification (SRS §13) | `docs/architecture/PROVIDER_FACTS.md` | Done: official sources, retrieved 02-12-2026; open items listed |
| 3 | High-level design | `docs/architecture/HLD.md` | Done |
| 4 | Low-level design | `docs/architecture/LLD.md` | Done |
| 5 | Data model, ERD, indexes, transaction boundaries, data inventory (PRIV-001) | `docs/architecture/DATA_MODEL.md` | Done |
| 6 | Billing invariants and wallet design | `docs/architecture/BILLING_DESIGN.md` + SRS §5 posting table | Done |
| 7 | API contracts | `docs/architecture/API_DESIGN.md`, `api/openapi.yaml` (draft, R2 public API) | Done |
| 8 | Sequence diagrams: onboarding, campaign, inbound webhook, OTP, media, payment | `docs/architecture/SEQUENCES.md` | Done |
| 9 | STRIDE threat model (SEC-009) | `docs/architecture/THREAT_MODEL.md` | Done |
| 10 | ADRs (auth, realtime, Redis, email, scanner, subscriptions, monorepo, plus data/money/outbox/audit/archival/API) | `docs/architecture/adr/` (ADR-001…014) | Done |
| 11 | Independent architecture review | `docs/reviews/PHASE2_ARCHITECTURE_REVIEW.md` | Done: 20 findings (5 High, 1 Medium-High, 9 Medium, 5 Low), all applied; re-check NOT EXECUTED |
| 12 | Updated requirements (CR-001, CR-002), traceability, risks | SRS/PRD/PERMISSION_MATRIX, `REQUIREMENTS_MATRIX`, `RISKS.md` | Done: 283 requirements, 59 stories, 0 errors |

## 2. Gate 2 checks (master prompt §41: justified stack, documented design, reviewed data, integration boundaries, threats)

| Check | Status | Evidence |
|---|---|---|
| Justified stack | PASS (pending your ADR approval) | ADR-001…014; D-020 baseline kept (MongoDB, Cloudinary, Next.js, BullMQ); auth chosen with verified facts |
| Documented design | PASS | HLD, LLD, DATA_MODEL, BILLING_DESIGN, SEQUENCES, API_DESIGN |
| Reviewed data model | PASS with caveat | Reviewed (lenses A/D); posting table arithmetic confirmed; data-model findings AR-08/11/12/19 applied; re-check of fixes not executed |
| Integration boundaries | PASS with open items | Adapter interfaces (LLD §9), webhook contracts (API_DESIGN §5), provider facts verified with dates; open items in PROVIDER_FACTS §7 |
| Threats | PASS | STRIDE over all SRS §2.2 boundaries + abuse cases, traced to requirements |
| Provider facts verified | PARTIAL | Most VERIFIED; Meta utility/auth-after-opt-out NOT VERIFIED (legal); Meta webhook timeout, some enums, UPI AutoPay limits, Atlas Free transactions (Phase 4 smoke test) open |
| Legal / tax | BLOCKED (production only) | PG-2/PG-4 unchanged |
| Managed-billing eligibility | BLOCKED (production only), now clarified | PROVIDER_FACTS M15; decision G2-1 |
| Performance validation | NOT EXECUTED (by design) | Phase 8, separate approved environment (R9) |

## 3. What changed since Gate 1 (needs your confirmation)

- **CR-001** (defect fixes from the re-review, no scope change): split payment order and payment state machines (new SM-009); scheduled campaigns can be paused; late settlement and `pending_reconciliation` defined; refunds/disputes use only the wallet (credit) portion, never the GST portion; normative ledger posting table; API vs UI permissions clarified; per-scope consent in §4.1; admin can suspend/remove only marketer and support members.
- **CR-003** (clarifications from the architecture review): billing only from delivered/read events; generation-based re-pricing for TPL-008; external refunds debit only the credit portion.
- **CR-002** (driven by verified provider facts): CRM-016 (business-scoped user IDs, contacts without phone numbers), TPL-008 (template category changes pause campaigns and re-price on resume), per-portfolio messaging limits and 80 mps default (WA-011), billing from `pricing.billable` (BILL-014), 30-day delivery-wait release (BILL-016), free-form messages reserve the `service` price (BILL-029), media delivery through an authorized proxy because Cloudinary signed URLs do not expire (MEDIA-005), Meta `user_preferences` stop handling (CRM-009).

## 4. Decisions needed from you at Gate 2

1. **G2-1 — Meta billing model (most important).** Verified: a plain Tech Provider cannot resell Meta messaging; each client then pays Meta directly. Reselling with a prepaid wallet (D-004) needs Solution Partner status or a partnership with a Solution Partner. The design supports both `managed` (wallet charges Meta cost + markup) and `direct` (client pays Meta; wallet charges only a platform fee, or nothing). Proposal: keep building `managed` as the target (it is a superset) and keep the business decision open under B2/PG-1. Please confirm, or tell me to make `direct` the R1 default.
2. **G2-2 — Development Redis.** Free tiers are weak for BullMQ (ADR-006). Options: (a) Upstash free with tuned polling and a quota alert (recommended start, ₹0, risk of quota interruptions); (b) approve a local Redis-compatible install (e.g. WSL2); (c) approve a small paid plan after a cost estimate.
3. **ADRs** ADR-001…014, in particular ADR-004 **Better Auth** (own tenancy/authz kept), ADR-005 SSE realtime, ADR-008 ClamAV scanner (mock in dev), ADR-009 per-period Razorpay Orders for subscriptions in R1.
4. **U-21:** reserve at the template's current provider category price with no buffer; reclassification handled by TPL-008 and BR-025.
5. **Meta `user_preferences` stop/resume:** stop → marketing opted out; resume recorded but not an automatic re-opt-in.
6. **Confirm CR-001, CR-002 and CR-003.**

## 5. Informational

- Meta requires eligible Indian businesses to move WhatsApp billing to INR by 31-12-2026 (delivery stops 01-01-2027 otherwise). This affects any real Meta business account you operate; the project itself uses only the mock provider now.
- Embedded Signup v4 and Meta App Review will be needed before Phase 6 live sandbox work.
- Atlas Free is suitable only for development (100 ops/s, 0.5 GB, no backups).

## 6. What happens after approval

Phase 3 (UI/UX): information architecture, navigation, screen specifications for all A10.6 areas, design system, states (loading/empty/error/disabled/unknown), accessibility plan (WCAG 2.2 AA), responsive layouts; stop at the Phase 3 approval checkpoint. No implementation, accounts, paid services or tunnels.

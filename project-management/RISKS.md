# Risk Register

Last updated: 02-12-2026 (Phase 1). Severity = likelihood × impact. Linked requirement and decision IDs refer to the SRS and PHASE0_DECISIONS.

| ID | Risk | Likelihood | Impact | Severity | Mitigation | Linked | Owner | Status |
|---|---|---|---|---|---|---|---|---|
| B1 | Local infra: no Docker daemon, WSL, MongoDB or Redis on Windows Server 2022 | Certain | Blocks Phase 4 | High → **Mitigated by decision** | D-012 Option C: Atlas free tier + cloud Redis free tier; Docker not required for dev | D-012 | User | Mitigated (verify free-tier limits at Gate 2) |
| B2 | Partner-managed billing eligibility (Solution Partner credit line or authorized partner) unresolved | High | Blocks production; shapes onboarding | **Critical** | Provider-independent adapter (WA-001, WA-014); production gate PG-1; no assumption of partner permissions | D-002, D-003, U-01 | User / business | Open |
| R3 | Prepaid-credit (RBI PPI) and GST treatment unverified | Medium | Legal/financial exposure | High | Non-transferable service credits (D-008); GST configurable (BR-023); PG-2/PG-4 gates; NEEDS LEGAL REVIEW | U-02, U-03 | User / legal | Open |
| R4 | Scope vs team of one (250 requirements across 2 releases) | High | Schedule, quality | High | Approved two-release split; Must/Should/Could priorities; Phase 5 dependency order; Should items deferrable | D-010 | PM | Open |
| R5 | Meta pricing and policy volatility (rate changes reported from 01-10-2026) | High | Billing errors | Medium | Versioned verified pricing (BILL-022/025); price snapshot (BR-005); reconciliation (BILL-024) | D-006 | Billing | Open |
| R6 | Auth.js in maintenance mode under Better Auth | Medium | Long-term maintainability | Medium | Comparison and ADR at Gate 2 (D-017); library-agnostic requirements | U-14 | Architect | Open |
| R7 | Paid-only capabilities (malware scan, backups, BSP fees, domain, hosting) vs no paid services | High | Security/recoverability gaps | Medium | ClamAV evaluation (U-13); fail-closed quarantine (MEDIA-004); cost estimates before requests (NFR-020) | D-016, D-019 | FinOps | Open |
| R8 | Windows Server **Evaluation** edition may expire | Low | Dev interruption | Low–Medium | Reproducible setup scripts; repo in git; cloud data services | — | User | Open |
| R9 | Free-tier limits (Atlas storage/connections, Redis memory/commands/eviction) too small for realistic load tests | High | NFR validation impossible on free tiers | Medium | Load tests use a dedicated (approved, cost-estimated) environment or local mocks; BullMQ requires a no-eviction policy [VERIFY] | NFR-002…007, A-08 | DevOps | Open |
| R10 | Cloud dev data services make the developer machine's network a dependency; secrets for cloud services on the dev host | Medium | Outage / secret leak | Medium | `.env` git-ignored; secret scanning (SEC-005); least-privilege DB users; IP allow-list on Atlas | SEC-005 | Dev | Open |
| R11 | Ambiguous provider outcomes and late billable events cause reconciliation mismatches | Medium | Revenue leakage or overcharge | High | unknown state (MSG-005); reservation hold + outstanding_charge (BILL-016); daily reconciliation (BILL-024) | BILL-014…016 | Billing | Open |
| R12 | Cross-tenant data leak through jobs, sockets, media or exports | Medium | Severe (trust, legal) | **Critical** | TEN-007, SEC-001, SEC-010 suite; independent tenant-isolation review at each gate | SEC-010 | Security | Open |
| R13 | Spam or abuse by tenants harms number quality or platform reputation | Medium | Account bans | High | Consent enforcement (BR-006/007), send caps and ramp (SEC-012), auto-pause (CAM-016), AUP (PRIV-007) | U-22 | Product | Open |
| R14 | Meta onboarding (Embedded Signup) unavailable without Tech Provider/Partner status | High | Cannot onboard real tenants | High | Manual test-asset onboarding in non-prod only (WA-003); production gated by PG-1 | WA-003 | Business | Open |
| R15 | Single super admin makes dual approval of adjustments impossible | High | Weak financial control | Medium | Flagged single-approver mode with audit until a second admin exists (U-06) | BILL-020 | Business | Open |
| R16 | Dev free-tier MongoDB has no backups | Certain | Dev data loss (synthetic only) | Low | Synthetic data reproducible by seed scripts; production backups per NFR-011 | A-08 | DevOps | Accepted |

# Risk Register

Last updated: 02-12-2026 (Phase 0)

| ID | Risk | Likelihood | Impact | Severity | Mitigation | Owner | Status |
|---|---|---|---|---|---|---|---|
| B1 | Local infra missing: Docker daemon not reachable, WSL absent, no MongoDB/Redis on Windows Server 2022 | Certain | Blocks Phase 4 | High | User chooses option (Docker/WSL, native installs, or free cloud dev instances); tests use mongodb-memory-server replica set | User decision | Open |
| B2 | Partner-managed billing eligibility (Meta Solution Partner credit line or BSP) unresolved | High | Blocks production; shapes WA adapter and onboarding | Critical | Mock adapter now; adapter interface independent of provider; production blocked until verified | User / business | Open |
| R3 | Prepaid credits (RBI PPI) and GST treatment unverified | Medium | Legal/financial | High | NEEDS LEGAL REVIEW before production; design ledger to support either treatment | User / legal | Open |
| R4 | Scope too large for team of 1 | High | Schedule/quality | High | MoSCoW release slicing at Gate 1 | PM | Open |
| R5 | Meta pricing/policy changes (e.g. reported 01-10-2026 India rate revision) | High | Billing errors | Medium | Versioned, effective-dated pricing snapshots; no hardcoded rates | Billing | Open |
| R6 | Auth.js in maintenance mode under Better Auth | Medium | Long-term maintainability | Medium | Evaluate Better Auth at Gate 2 | Architect | Open |
| R7 | Required capabilities may be paid-only (malware scan add-on, BSP fees, domain, hosting) vs. no-paid-services constraint | Medium | Feature gaps | Medium | Identify free alternatives (e.g. ClamAV); request approval for any spend | FinOps | Open |
| R8 | Windows Server Evaluation edition may expire | Low | Dev environment interruption | Low–Medium | Keep environment reproducible (Compose/scripts); confirm license | User | Open |

# Spectra Connect — Threat Model (STRIDE)

| Field | Value |
|---|---|
| Version | 0.1 (Phase 2 draft for Gate 2) |
| Date | 02-12-2026 |
| Requirement | SEC-009 |
| Scope | Trust boundaries in SRS §2.2; R1 fully, R2 surfaces summarized |
| Method | STRIDE per boundary; each threat has a mitigation traced to requirements and a verification. Residual risk ratings: L/M/H after mitigation |

## 1. Assets

| Asset | Why it matters |
|---|---|
| Wallet balances, ledger, payment records | Direct financial loss or fraud |
| End-customer personal data (phones, messages, media, consent) | Privacy harm; DPDP exposure [NEEDS LEGAL REVIEW] |
| Provider credentials (Meta tokens, Razorpay keys, Cloudinary secret, webhook secrets) | Account takeover, spam, financial fraud |
| Tenant users' accounts and sessions | Access to everything above |
| Sending reputation of numbers (quality rating) | Business continuity for tenants |
| Platform admin capabilities | Cross-tenant blast radius |

## 2. Trust boundaries and data flow

```mermaid
flowchart LR
  BR[Browser] -- TB1 HTTPS cookies --> WEB[apps/web]
  APIC[API client R2] -- TB2 API key --> WEB
  META[Meta] -- TB3 signed webhooks --> WEB
  RZP[Razorpay] -- TB3 signed webhooks --> WEB
  CLD[Cloudinary] -- TB3 notifications --> WEB
  BR -- TB4 signed direct upload --> CLD
  WEB & WK[apps/worker] -- TB5 TLS --> DB[(MongoDB)] & RD[(Redis)]
  WK -- TB6 outbound API --> META & RZP & CLD
  WK -- TB7 R2 HTTP node / outbound webhooks --> NET[Internet]
  ADM[Platform admin] -- TB8 admin area --> WEB
  WK -- TB9 --> SCAN[Scanner]
```

## 3. Threats and mitigations

### TB1 Browser ↔ web app

| # | STRIDE | Threat | Mitigation | Reqs | Verification | Residual |
|---|---|---|---|---|---|---|
| T1 | S | Credential stuffing / brute force | Per-account + per-IP throttles, identical responses, MFA for privileged roles | AUTH-003/004 | Integration + security tests | M |
| T2 | S | Session theft / fixation | HttpOnly Secure SameSite cookies, rotation on login and privilege change, DB-backed revocable sessions, idle/absolute timeouts | AUTH-007/008/009 | Tests | L |
| T3 | T | CSRF on cookie-authenticated mutations | Same-origin checks + SameSite; server actions origin check | AUTH-008 | Negative tests | L |
| T4 | E | IDOR / cross-tenant object access | Tenant context from session only; tenant-scoped repos + model plugin; 404 policy | TEN-002/007, SEC-001 | SEC-010 generated suite (TEST-001) | L |
| T5 | E | Vertical escalation via role grants or self role change | TEN-004 grant rules, re-auth for privileged grants | TEN-004, AUTH-010 | FS-29/30 tests | L |
| T6 | I | Stored XSS from customer messages, names, CSV data | React escaping, no raw HTML, CSP nonce, sanitized filenames | SEC-002/003 | Header test + payload tests | L |
| T7 | I | CSV formula injection on exports | Cell neutralization | CRM-004 | Unit tests | L |
| T8 | D | Expensive queries / exports abuse | Rate limits, async exports, pagination caps, tenant-prefixed indexes | SEC-004, CRM-012 | Load tests (Phase 8) | M |
| T9 | R | User denies performing sensitive action | Audit log with actor, IP, UA, correlation ID; insert-only | AUDIT-001/003 | Tests | L |
| T10 | T | Client tampering with prices, balances, recipients | Prices and estimates computed server-side; client values ignored | CAM-003, BILL-011 | Tests | L |

### TB2 API client ↔ public API (R2)

| # | STRIDE | Threat | Mitigation | Reqs | Residual |
|---|---|---|---|---|---|
| T11 | S | Stolen API key | Keyed-hash storage, prefix IDs, scopes, expiry, rotation, last-used tracking, per-key rate limits | API-002/004 | M |
| T12 | E | Key used for another tenant | Tenant derived from key only; body tenant fields rejected | API-008 | L |
| T13 | T | Replayed POSTs double-send | Idempotency-Key store, message idempotency | API-003, MSG-007 | L |
| T14 | D/$ | OTP toll fraud (SMS-pumping-like abuse) | Country allow-list, velocity limits, daily spend cap, alerting | OTP-004 | M |

### TB3 Provider webhooks ↔ ingress

| # | STRIDE | Threat | Mitigation | Reqs | Residual |
|---|---|---|---|---|---|
| T15 | S | Forged Meta/Razorpay/Cloudinary webhooks (fake payment captured, fake inbound) | Signature over raw bytes before parsing; secrets in secret store; credit only after server-side API confirmation or verified webhook with amount match | WA-006, BILL-011, SEC-011 | L |
| T16 | T | Replay of valid old webhooks | Dedup keys per source; timestamp window where signed | WA-007, SEC-011 | L |
| T17 | E | Event attributed to wrong tenant | Tenant resolved only from stored number/order mappings; unmapped → quarantine | WA-008 | L |
| T18 | D | Webhook floods | Body limits, per-IP limits for unauthenticated traffic, fast persist-then-ack, backpressure | SEC-004, FS-47 | M |
| T19 | I | Sensitive payloads retained | 30-day TTL, encryption of sensitive payload fields, erasure propagation | PRIV-006, D-026 | L |

### TB4 Browser ↔ Cloudinary (direct upload)

| # | STRIDE | Threat | Mitigation | Reqs | Residual |
|---|---|---|---|---|---|
| T20 | S/T | Forged upload or overwriting another tenant's asset | Server-generated public_id in the signature; upload intent bound to user/org; confirmation via Admin API | MEDIA-001/002 | L |
| T21 | T | Malicious file (malware, polyglot, SVG script) | Private-first, validation of actual type, scan fail-closed, no SVG for public, no server-side rendering | MEDIA-003/004, SEC-013 | M (scanner detection limits) |
| T22 | I | Confidential media exposed by URL | Authenticated delivery, authorized streaming proxy, short-lived URLs only if expiry verified | MEDIA-005 | L |
| T23 | D/$ | Storage exhaustion / cost abuse | Quotas before signing and after upload, upload rate limits, orphan cleanup | MEDIA-009/011, SEC-004 | M |

### TB5 Services ↔ MongoDB / Redis

| # | STRIDE | Threat | Mitigation | Reqs | Residual |
|---|---|---|---|---|---|
| T24 | I | Database credential leak | Secrets outside repo, TLS, least-privilege DB users (app vs migration vs reporting), Atlas IP access list | SEC-005/006 | M |
| T25 | T | Ledger/audit tampering by application bugs | No update/delete code paths, insert-only role where feasible, reconciliation, hash-chain evaluation (ADR-012) | BR-002, AUDIT-003, BILL-024 | M |
| T26 | T/D | Redis eviction or loss corrupts queues/limits | `noeviction` policy requirement, outbox recovery, conservative fallback limits, money never in Redis | NFR-013, FS-31/48 | L |
| T27 | I | NoSQL operator injection (`$where`, `$gt` in input) | Zod schemas with strict types; Mongoose `sanitizeFilter`; no user-built query operators except through the segment AST compiler | SEC-002 | L |

### TB6 Workers ↔ providers (outbound)

| # | STRIDE | Threat | Mitigation | Reqs | Residual |
|---|---|---|---|---|---|
| T28 | I | Tokens leaked in logs or errors | Redaction, never log URLs with tokens, encrypted at rest | WA-005, SEC-008 | L |
| T29 | T/$ | Duplicate sends after ambiguous timeouts | `unknown` state, no blind retries, reconciliation | MSG-005 | L |
| T30 | S | SSRF via inbound media URLs | Only allow-listed provider hosts, bounded size/time, no redirects off-list | MEDIA-008 | L |
| T31 | D | Provider outage cascades | Circuit breaker, bounded retries, campaign auto-pause | FS-42/43 | M |

### TB7 Automation HTTP node and outbound webhooks (R2)

| # | STRIDE | Threat | Mitigation | Reqs | Residual |
|---|---|---|---|---|---|
| T32 | E/I | SSRF to metadata/internal services | DNS-resolved IP checks at connect time, redirect re-validation, HTTPS only, egress proxy in production (Phase 9 option) | AUTO-009, HOOK-001 | M |
| T33 | S | Receivers cannot authenticate our callbacks | HMAC over timestamp + body, ±5 min window | HOOK-002 | L |
| T34 | D | Runaway automations | Budgets per run and org | AUTO-005 | L |

### TB8 Platform admin ↔ tenant data

| # | STRIDE | Threat | Mitigation | Reqs | Residual |
|---|---|---|---|---|---|
| T35 | E | Malicious or compromised admin reads or alters tenant data | No impersonation, break-glass with reason + owner notification, MFA + short sessions, re-auth for money actions, dual approval above threshold | ADMIN-009, BILL-020, AUTH-009 | M |
| T36 | S | Unauthorized creation of super admins | Operator-only command with server access, audited | AUTH-013 | L |
| T37 | R | Admin denies an adjustment | Ledger + audit with reason/ticket | BILL-020, ADMIN-010 | L |

### TB9 Worker ↔ scanner

| # | STRIDE | Threat | Mitigation | Reqs | Residual |
|---|---|---|---|---|---|
| T38 | D | Scanner down → files usable unscanned | Fail-closed quarantine, alert, never bypass | MEDIA-004 | L |
| T39 | E | Scanner exploited by malicious file | Isolated container, no network egress except signature updates, resource limits, non-root | ADR-008 | M |

## 4. Business-logic abuse cases

| # | Abuse | Mitigation | Reqs |
|---|---|---|---|
| A1 | Launch two campaigns concurrently to overspend | Atomic conditional reservation; launch lock per campaign | BILL-013, FS-01 |
| A2 | Opt-out bypass by re-importing a contact | Suppression by phone hash persists across deletion and import | CRM-010/011 |
| A3 | Spam via new orgs harming shared reputation | Per-org caps and ramp-up, auto-pause on failure rate, suspension | SEC-012, CAM-016 |
| A4 | Refund + chargeback double recovery | Refund limited to unreserved, credit portion; disputes hold credit portion; outstanding blocks sending | BILL-019/021 |
| A5 | Exploit price change timing | Snapshot at reservation; versions immutable | BR-005, BILL-022 |
| A6 | Recharge with tampered amount at checkout | Order amount fixed server-side; capture amount must match | BILL-011 |

## 5. Open items

- Validate webhook signature schemes and replay properties per source (PROVIDER_FACTS).
- Decide audit hash-chaining (ADR-012).
- Phase 8: penetration-style test plan derived from this table; dependency and secret scanning in CI (SEC-005/007).

# Phase 1 — Independent Requirements Review Record

| Field | Value |
|---|---|
| Date | 02-12-2026 |
| Reviewer | Independent general-purpose subagent (read-only; did not author the documents) |
| Scope | PRD, SRS, PERMISSION_MATRIX against the master prompt (A, A10, B §11/§26/§41) and PHASE0_DECISIONS |
| Lenses | A: billing & financial integrity · B: tenant isolation, security & privacy · C: completeness, consistency & testability |
| Reviewer verdict | "Ready for Gate 1 after fixes": no architectural rework needed |
| Findings | 25 (2 Critical, 12 High, 9 Medium, 1 Low, 1 suggestion-only) |
| Disposition | All 25 accepted and applied to the documents on 02-12-2026 |
| Re-review of fixes | **NOT EXECUTED.** Fixes were applied by the author; only the automated cross-reference check was re-run (0 errors). An independent re-review is recommended at the start of Phase 2. |

## Findings and dispositions

| ID | Lens | Severity | Finding (summary) | Resolution |
|---|---|---|---|---|
| RV-01 | A | Critical | Recharge credited only if the checkout callback arrives, so a closed browser means a paid recharge is never credited; contradicted FS-03 | BILL-011 rewritten: first of verified webhook or server API fetch showing `captured`; callback is only a hint; sweeper; FS-03 updated |
| RV-02 | A | Critical | Releasing reservations at campaign completion freed money for submitted-but-unbilled messages | Per-message reservation lines (BILL-013, BILL-015, SM-003); `financially_closed` state; PRD J5 updated |
| RV-03 | A | High | Multiple captured payments per order could double-credit | BILL-012: unique order ID for credits; extra payments → reconciliation + refund |
| RV-04 | A | High | Refund timing, async status, external refunds, cumulative limits undefined | BILL-019 rewritten with `refund_pending` hold and event-driven debit; FS-17 |
| RV-05 | A | High | Chargebacks only "Should"; lifecycle missing | BILL-021 → Must, with full dispute lifecycle |
| RV-06 | A | High | Fractional-paise and FX provider rates not designed | BILL-022 high-precision unit + FX fields; BILL-023 single rounding point |
| RV-07 | A | High | Outstanding charges not in the balance invariant | BR-029 outstanding bucket; §5 invariant; BILL-016; BILL-024(c) |
| RV-08 | A | High | Reclassification pricing version and reversal undefined | BR-025 rewritten; MSG-002 reversal rule |
| RV-09 | A | High | pending_payment orgs could send; balance on cancellation undefined | BR-011 extended; BILL-028 added |
| RV-10 | A | Medium | Reservations undefined for non-campaign sends | BILL-029 added |
| RV-11 | A | Medium | Pricing scope precedence, activation, below-cost and tax-inclusive matching unclear | BILL-022 precedence and activation rules; BILL-011 credit_amount + tax_amount |
| RV-12 | A | Medium | Paused campaigns hold funds indefinitely | CAM-017 (auto-cancel after 14 days, U-24) |
| RV-13 | B | High | API key privilege model inconsistent; stale creator privileges | API-002 + scope-by-role table in PERMISSION_MATRIX |
| RV-14 | B | High | Admin could escalate via granting billing_manager/developer; self role change; threshold contradiction | TEN-004 grantable-roles rule; no self role change; TEN-008 fixed; matrix updated |
| RV-15 | B | High | Erasure incomplete and delayed; raw phone kept in suppression; financial audit retention | CRM-010 hashed suppression; CRM-013 immediate; PRIV-006 enumerated stores; §11 |
| RV-16 | B/C | High | Signed URL expiry asserted as fact; public logo before validation; SVG XSS | MEDIA-005 [VERIFY] + proxy fallback; MEDIA-001 private-first, no SVG on public |
| RV-17 | B | Medium | Scanner outage over 24 h would delete customer attachments | MEDIA-011 rewritten (never delete for scan delay) |
| RV-18 | B | Medium | Webhook dedup keys and replay windows undefined | WA-007 per-source keys; SEC-011 ±5 min |
| RV-19 | B | Medium | Missing email change, MFA recovery, super-admin provisioning, account deletion; re-auth list incomplete | AUTH-011…014; AUTH-010 list extended; PRD timing aligned (60 s) |
| RV-20 | B | Medium | API sends not bound to guards; OTP toll-fraud | API-009, OTP-004 |
| RV-21 | C | High | State machines inconsistent between PRD and SRS | SRS §3.16 SM-001…SM-008 authoritative; PRD §8 informative |
| RV-22 | C | High | Seven of eight A10.8 QA matrices unspecified; eligibility scattered | TEST-001…009; BR-028 + §4.1 decision table; U-23 proposed default |
| RV-23 | C | Medium | Missing failure scenarios | FS-41…FS-52; NFR-022 |
| RV-24 | C | Medium | Untestable criteria; matrix gaps; inconsistent status codes | Numeric defaults (AUTH-003, CAM-007, SEC-004, AUTO-005, INBOX-010); matrix rows; SEC-001 status-code policy |
| RV-25 | C | Low | Missing [VERIFY] markers; bcrypt limit; 1:1 send entry point; non-existent role | TPL-001, MEDIA-002, OTP-003 markers; AUTH-002; MSG-009; US-122 |

## Items the reviewer praised (kept as-is)
VERIFY/legal markers and production gates; core wallet design (atomic reservation, append-only ledger, paise/bps, snapshots); honest `unknown` handling with outbox; tenant derivation from server-side sources only; media fail-closed pipeline and SSRF rules.

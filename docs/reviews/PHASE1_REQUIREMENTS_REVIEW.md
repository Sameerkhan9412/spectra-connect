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
| Re-review of fixes | **EXECUTED 02-12-2026** by a second independent subagent (read-only): 24 FIXED, 1 PARTIAL (RV-21), 11 new findings NF-01…NF-11 (2 High, 6 Medium, 3 Low), all applied as change CR-001 (see below). A re-check of the CR-001 edits is part of the Phase 2 architecture review. |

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

## Re-review (02-12-2026) and change CR-001

Verdict: "24 of the 25 fixes are applied, and RV-21 is partial. The fixes introduced state-machine gaps (NF-01, NF-02) and money-model ambiguities (NF-03…NF-06) that should be fixed before the Gate 2 data design. None of them needs architectural rework."

| ID | Sev | Finding | Resolution (CR-001, applied 02-12-2026) |
|---|---|---|---|
| NF-01 | High | SM-005 mixed order and payment states; refunds/disputes impossible from `credited`; no repeated partial refunds; no late capture after expiry | SM-005 rewritten as order SM (incl. expired/failed→paid); new **SM-009** payment SM with refund_pending, partially_refunded, disputed |
| NF-02 | High | No `scheduled→paused` although TEN-009/WA-010 pause scheduled campaigns | SM-001: scheduled→paused and paused→scheduled / failed_missed / failed_insufficient_funds |
| NF-03 | Medium | `failed_unreconciled` missing from MSG-002, no exit; late settlement after release not modelled | MSG-002 state list; SM-002 exit transition; SM-003 + BILL-016 late settlement with the same per-message key, without reopening the line |
| NF-04 | Medium | `pending_reconciliation` trigger and fund status unclear | SM-003: entered when the message becomes unknown, funds stay held, released at window expiry |
| NF-05 | Medium | Refunds/disputes could debit the GST portion from the wallet; subscription disputes touched the wallet | BILL-019 credit-portion mapping + proportional tax [NEEDS LEGAL REVIEW]; BILL-021 credit-portion holds; subscription disputes never touch the wallet |
| NF-06 | Medium | Ledger signs undefined; stale BR-002/BILL-010/§5 text | §5 normative posting table with per-bucket deltas and total effect; BR-002 and BILL-010 updated; §5 ranges fixed |
| NF-07 | Medium | API scopes vs UI matrix; TEN-004 rationale wrong about API-key powers | PERMISSION_MATRIX states API capability is deliberately separate; TEN-004 rationale corrected |
| NF-08 | Medium | §4.1 allowed authentication templates on utility-only consent | §4.1 evaluated per consent scope; CRM-009 opt-out sets all scopes |
| NF-09 | Low | SM-006 missing quarantined→rejected and public promotion | SM-006 updated |
| NF-10 | Low | Admin suspend/remove scope unclear; PRD persona conflicted | TEN-004, PERMISSION_MATRIX and PRD persona aligned |
| NF-11 | Low | "outstanding_charge" vs "outstanding"; hold-release and refund-while-outstanding rules; HOOK-002 replay window | Term unified (BR-011, FS-15/18); outstanding rule in §5; refunds blocked while outstanding > 0; HOOK-002 ±5 min |

Traceability regenerated after CR-001: 281 requirements, 59 stories, 0 errors.
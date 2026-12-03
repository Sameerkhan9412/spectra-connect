# Gate 1 Decisions

| Field | Value |
|---|---|
| Date | 02-12-2026 |
| Decision maker | Project owner (user) |
| Source | User message: "Gate 1 approved with proposed defaults, proceed to Phase 2" |
| Effect | Gate 1 PASSED. Phase 2 (Architecture) authorized. All items below are **provisional** and can change through change control. |

| ID | Decision | Requirements affected |
|---|---|---|
| D-022 | Gate 1 approved; Phase 2 authorized (stop at Gate 2). | — |
| D-023 | NFR targets in SRS §9 approved as provisional: 99.5% availability; dashboard p95 ≤ 400 ms read / 800 ms write; webhook ack p95 ≤ 500 ms; inbox ≤ 3 s; 10k-recipient campaign ≤ 10 min on the mock provider; production RPO ≤ 1 h / RTO ≤ 4 h (paid backup tier needs a separate cost approval). | NFR-001…022 |
| D-024 | Send-eligibility policy approved: an opt-out blocks marketing **and** utility templates; authentication templates only when contact-requested; replies within a contact-opened service window remain allowed. Still [VERIFY Meta policy] at Gate 2. | BR-007, BR-028, §4.1, U-23 |
| D-025 | Role-grant rule approved: admins grant only marketer and support_agent; only owners grant admin, billing_manager, developer and a second owner; nobody changes their own role. | TEN-004, PERMISSION_MATRIX |
| D-026 | Retention defaults in SRS §11 approved provisionally (e.g. message bodies 12 months, ledger 8 years). Still NEEDS LEGAL REVIEW before production (PG-2). | SRS §11, U-11, PRIV-* |
| D-027 | Smaller defaults approved: marketer contact export off unless the owner enables it (U-19); STOP/UNSUBSCRIBE/START keywords, English (U-20); paused campaigns auto-cancel after 14 days (U-24); 7-day past-due grace (U-05); 72 h reconciliation window; ₹200 low-balance default. | U-05, U-19, U-20, U-24, CAM-017, BILL-*, NOTIF-* |

## Change control after Gate 1

| CR | Date | Change | Reason | Approval |
|---|---|---|---|---|
| CR-001 | 02-12-2026 | Consistency fixes to SRS/PRD/PERMISSION_MATRIX (NF-01…NF-11); adds SM-009 | Independent re-review findings; no change to scope or approved defaults | Applied in Phase 2 as defect corrections; **presented for confirmation at Gate 2** (confirmed, D-034) |
| CR-002 | 02-12-2026 | Provider-fact driven changes: new CRM-016 (BSUID) and TPL-008 (category changes); updates to MSG-001, WA-006, WA-009, WA-011, BILL-014, BILL-016, BILL-029, MEDIA-005, CRM-009, SM-003, U-21 proposal, SRS §13 status | Official provider documentation verified 02-12-2026 (`docs/architecture/PROVIDER_FACTS.md`) | **Presented for confirmation at Gate 2** (confirmed, D-034) |
| CR-003 | 02-12-2026 | Clarifications from the independent architecture review: billing only from delivered/read events (BILL-014), TPL-008 re-pricing mechanism, credit-portion debit for external refunds (BILL-019) | Review findings AR-07, AR-02, AR-13 | **Presented for confirmation at Gate 2** (confirmed, D-034) |
| CR-004 | 02-12-2026 | Re-check fixes RC-01…RC-08: eager re-pricing (TPL-008 wording), CRM-013 erasure timing clarified (full propagation within 24 h, provisional), SRS §5 release keying aligned | Independent re-check after Gate 2 found 2 High money-integrity gaps | Applied as defect corrections; **presented for confirmation at the Phase 3 checkpoint** |
| CR-005 | 02-12-2026 | PERMISSION_MATRIX: new MSG-009 row (OWN/ADM/MKT allowed, SUP for visible contacts, DEV/BIL denied) | Independent UX review UX-13: MSG-009 roles were undefined | **Presented for confirmation at the Phase 3 checkpoint** |

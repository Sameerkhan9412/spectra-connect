# Phase 3 — Independent UX / Accessibility / Requirements Review Record

| Field | Value |
|---|---|
| Date | 02-12-2026 |
| Reviewer | Independent general-purpose subagent (read-only; did not author the documents) |
| Scope | `docs/ux/UX_SPEC.md`, `DESIGN_SYSTEM.md`, `ACCESSIBILITY_PLAN.md`, `WIREFRAMES.md` against PRD, SRS (R1 rows, §3.16, §4.1, NFRs), PERMISSION_MATRIX and master prompt A10.6. Not read: SRS §5–13 beyond targeted searches, PRD §8–11, architecture docs; token contrast ratios not computed |
| Verdict | "Ready after fixes": structure and coverage strong; UX-01 and UX-02 gave users wrong policy/charge information |
| Findings | 16 (2 High, 10 Medium, 4 Low) |
| Disposition | All 16 accepted and applied 02-12-2026. Re-check of the fixes: **NOT EXECUTED** |

## Findings and dispositions

| ID | Sev | Finding (summary) | Resolution |
|---|---|---|---|
| UX-01 | High | Template picker hid only marketing for opted-out contacts; §4.1 also blocks utility and unknown-consent scopes | UX_SPEC §5.4/§5.5: picker evaluates §4.1 per category scope, disabled with reason; auth templates not offered in inbox or to BSUID-only contacts; same for MSG-009 |
| UX-02 | High | "Not confirmed … you were not charged" ignored possible late settlement | Label text: "Not charged so far. If WhatsApp later confirms delivery, it will be charged." |
| UX-03 | Medium | Payment vocabulary merged SM-005/SM-009 and missed states; media missed expired/deleted | Separate order and payment rows covering all states; subscription "activated"; media, membership and organization rows added |
| UX-04 | Medium | "(excl. GST)" on credit spends implied GST twice | "from credits"; GST only where money is paid; wording NEEDS LEGAL REVIEW in one catalogue entry |
| UX-05 | Medium | W4 counters didn't add up; reservation ignored exclusions; estimate figures inconsistent | Counters defined as mutually exclusive current states; W4 figures recalculated (sum 10,000; ₹8,580.00 reserved); ₹2,464.00 used consistently |
| UX-06 | Medium | "Sent to WhatsApp" vs "Sent" confusing | submitted → "Accepted by WhatsApp" |
| UX-07 | Medium | No Reports screen spec | UX_SPEC §5.7a Reports (tabs, REPORT-003, export permissions, chart table alternatives) |
| UX-08 | Medium | Missing UI homes (quick-reply management, MFA resets, org MFA policy, account deletion, imported templates, CAM-017 warning, TPL-008 resume flow, custom-field delete rule) | Added to §5.4, §5.6, §5.7, §5.10, §5.11 |
| UX-09 | Medium | Shortfall blocked scheduling/approval | Shortfall blocks only "Send now"; warning for scheduled/approval paths (§5.7, W3) |
| UX-10 | Medium | Inbox cost pattern inconsistent; incomplete disabled reasons | Single inline-estimate pattern; full BR-011 disabled-reason list (§5.4, W2) |
| UX-11 | Medium | Status text only on hover; unexplained ⚠ | Non-success states always show visible text (§4.2, W2, W10) |
| UX-12 | Medium | Missing WCAG criteria (1.4.13, 2.4.2, 2.5.3, 1.3.4, 2.2.1 toasts); 320 vs 360 px | ACCESSIBILITY_PLAN §2 rows added; both reflow targets stated |
| UX-13 | Low | Role gating gaps (view-only settings, support assignment, billing controls, MSG-009 roles, marketer media delete, billing manager on campaigns) | Explicit gating in §3.2, §5.4, §5.7, §5.8, §5.9, §5.10; PERMISSION_MATRIX MSG-009 row (CR-005) |
| UX-14 | Low | Mobile composer lacked note toggle and template path | W10 updated |
| UX-15 | Low | "Closed" hid outcome; missing labels (cancel at period end, pending deletion, membership) | §4.2 rows and banner added |
| UX-16 | Low | Re-auth "data export" ambiguous; refund form lacked caps and GST portion | §4.5 aligned with AUTH-010 (tenant export only); refund form shows per-payment cap and proportional GST (NEEDS LEGAL REVIEW) |

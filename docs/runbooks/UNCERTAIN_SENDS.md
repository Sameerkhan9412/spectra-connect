# Uncertain message outcomes: reconciliation and escalation

| Field | Value |
|---|---|
| Owner | Platform Security Administrator (escalations are platform-admin work, ADMIN-007) |
| Decisions | D-070 (owner, 04-12-2026), CR-009 (BILL-016, SM-002, SM-003), MSG-005, WA-012 |
| Status | Provisional: the 72-hour window and the evidence rules need confirmation from live data (6g) |

## 1. What "uncertain" means

A send is **uncertain** (message status `unknown`) when we cannot tell whether Meta accepted it:

- the request timed out or the connection dropped after it was sent;
- Meta answered with HTTP 5xx, or with an "unknown / temporarily unavailable" code;
- Meta answered without a readable message ID;
- a worker crashed or its dispatch lease expired while a send was in flight (CAM-014).

Meta may or may not have delivered the message, and may or may not bill us for it.

## 2. Rules (D-070)

1. **Never re-send automatically.** A second send could reach the customer twice and be billed twice (WA-012, MSG-005).
2. **Never release reserved funds just because time passed.** The amount stays reserved until there is evidence: a status from Meta, or an administrator's documented decision.
3. **Every decision is audited**: who decided, when, what and why.

## 3. Automatic steps (no human action)

| Step | When | What the system does |
|---|---|---|
| 1. Hold | At once | Message `unknown`; its reservation line moves to `pending_reconciliation`. The funds stay held. Nothing is re-sent |
| 2. Webhook reconciliation | Any time | Every send carries our message ID as callback data. When Meta's status webhook arrives (sent, delivered, read or failed), the message takes that status and the line settles (billable) or is released (non-billable), exactly once |
| 3. Escalation | When the reconciliation window ends (72 h, D-027, provisional) with no status | The line is marked **escalated** and a reconciliation case of kind `unknown_outcome_escalated` opens in the admin console. **The funds stay held.** The organization's available balance does not change |

A status webhook arriving after escalation still settles or releases the line automatically, and the case is then **closed automatically** with a note saying so.

The same rules apply to a send that was **attempted but never answered** (a worker crashed after calling Meta, or the send job gave up): when its delivery wait ends it is marked `unknown` and escalated like any other uncertain send, never released.

## 4. Admin procedure (escalated cases)

Admin console → **Cases** → filter `unknown_outcome_escalated`.

1. **Gather evidence**, in this order:
   - the message's status history and our webhook log for its callback data (our message ID);
   - Meta's records for the WhatsApp Business Account: message insights or analytics, and the billing or conversation report for the date (WhatsApp Manager). [VERIFY 6g: which Meta report shows per-message billing];
   - whether the recipient replied, which proves delivery.
2. **Decide**:

   | Evidence | Decision | Effect |
   |---|---|---|
   | Meta's records show the message was delivered or billed | **Charge** (two administrators, §4a) | The line settles at the message's snapshot price (the same per-message key as a webhook settlement, so it can never be charged twice). The message stays `unknown` in its history, with the decision recorded |
   | Meta's records show it was not sent or not billed, or there is no record after a reasonable search | **Release** (one administrator) | The reserved amount returns to the organization's available balance. The message becomes `failed_unreconciled` |
   | Not yet clear | Add a note and leave the case open | The funds stay held |

   A note alone can never close an escalated case while its amount is held: the console refuses, so funds cannot be left held with no open case.

   If Meta later reports a **failure** for a message that was charged, a `failed_after_charge` case opens for review. Nothing is reversed automatically.

3. Every step needs **re-authentication** and a **written reason** of at least 10 characters that names the evidence. Each writes a platform audit record and resolves the case in the same transaction as the money change.
4. Never re-send from the console. If the customer still needs the message, they send it again themselves, as a new, separately billed message.

## 4a. Charging (D-078)

Charging takes money from the customer, so it needs two administrators:

1. The first records the support ticket reference, the justification, the evidence source and where it is kept, the status Meta shows (**delivered, read or billed**) and the date in the evidence.
2. A **different** administrator checks the ticket and the evidence and approves or rejects. Nobody can approve their own request, and there is no single-administrator fallback.

A missing status is not evidence and cannot be selected. Both administrators, the times, the evidence references and the outcome are kept in the decision record and the audit logs, and the organization is notified. If the amount is released or Meta reports a status first, the pending request is closed.

## 5. Timelines and reporting

- The admin console's case list shows open escalations. Review them at least **weekly** (provisional), and before monthly reconciliation.
- The daily reconciliation check (BILL-024) counts escalated lines as held funds, so totals still balance.
- Customer view: the message shows "Unknown" (REPORT-005), never "Delivered". The reserved amount appears as held, not spent.

## 6. Open items

- Confirm the 72-hour window and Meta's per-message billing evidence once live traffic exists (6g).
- Customers are notified (D-078): funds held longer than 24 h (`HELD_FUNDS_NOTICE_HOURS`), investigation started, charged or released. Email delivery to real addresses waits for Resend.
- Legal review of customer wording for held funds: [NEEDS LEGAL REVIEW].

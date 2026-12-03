# Spectra Connect — UI/UX Specification

| Field | Value |
|---|---|
| Version | 0.1 (Phase 3 draft for approval) |
| Date | 02-12-2026 |
| Inputs | PRD 1.0 (journeys J1–J12, personas), SRS 1.0 + CR-001…003, PERMISSION_MATRIX, master prompt A10.6, Gate 2 architecture |
| Related | [Design system](DESIGN_SYSTEM.md) · [Wireframes](WIREFRAMES.md) · [Accessibility plan](ACCESSIBILITY_PLAN.md) |
| Product name | Shown as `{brandName}` everywhere; configurable (PLAT-001). "Spectra Connect" is only the default value |

## 1. UX principles

1. **Honest status, always.** Never show a message, payment or campaign as more successful than the authoritative record says. "Outcome unknown" and "Pending" are first-class, visibly distinct states (REPORT-005).
2. **Money is explicit before it moves.** Every action that reserves or spends credits shows the estimate, the pricing version date, the available balance and any shortfall *before* confirmation (CAM-003, INBOX-003). Amounts are labelled "estimate" until settled.
3. **Explain every disabled control.** A disabled button always has visible text (not only a tooltip) saying why and how to fix it (e.g. "Outside the 24-hour window: send an approved template instead").
4. **Consent and policy guardrails are part of the flow,** not errors at the end: eligibility breakdowns, opt-out badges and window indicators appear where decisions are made.
5. **Role-shaped, not role-hidden.** Navigation shows only what the role can use; deep links to forbidden pages show a clear "You don't have access" page (403) or "Not found" (404) per SEC-001, never a broken screen.
6. **Irreversible means confirm.** Sends, launches, cancels, deletions, refunds and role changes use confirmation dialogs that state the consequence in plain words; the riskiest ones need typed confirmation or re-authentication (AUTH-010).
7. **India-first localization:** English (en-IN), ₹ with lakh grouping (₹1,00,000.00), DD-MM-YYYY, org timezone shown next to every scheduled time (NFR-019).
8. **Accessible and responsive by default:** WCAG 2.2 AA, keyboard-complete, usable at 360 px width (NFR-009/010).

## 2. Information architecture

### 2.1 Application areas

| Area | Base route | Audience |
|---|---|---|
| Public site | `/`, `/pricing`, `/legal/*` | Visitors (PLAT-005) |
| Authentication | `/login`, `/signup`, `/verify-email`, `/forgot-password`, `/reset-password`, `/mfa/*`, `/invite/{token}` | Users |
| Onboarding | `/onboarding` | New owners |
| Tenant app | `/app/*` (org in session, not in URL) | Tenant members |
| Platform admin | `/admin/*` (separate layout and authorization, ADMIN-001) | Super admins |

The active organization is stored in the server session (TEN-002) and switched with the org switcher; it never appears in URLs, so links cannot be used to reach another tenant.

### 2.2 Tenant app sitemap

```
/app
├── Overview (dashboard)                       /app
├── Inbox                                      /app/inbox, /app/inbox/{conversationId}
├── Contacts                                   /app/contacts, /app/contacts/{id}
│   ├── Import                                 /app/contacts/import, /app/contacts/import/{jobId}
│   ├── Groups & segments                      /app/contacts/groups, /app/contacts/segments
│   └── Custom fields                          /app/contacts/fields
├── Templates                                  /app/templates, /app/templates/new, /app/templates/{id}
├── Campaigns                                  /app/campaigns, /app/campaigns/new, /app/campaigns/{id} (wizard or report by state)
├── Automations (R2)                           /app/automations, /app/automations/{id}, /app/automations/{id}/runs
├── Media library                              /app/media
├── Reports                                    /app/reports (overview, usage & spend)
├── Billing                                    /app/billing (wallet), /app/billing/ledger, /app/billing/recharge,
│                                              /app/billing/subscription, /app/billing/payments, /app/billing/invoices (R2)
├── Developers (R2)                            /app/developers/keys, /app/developers/webhooks, /app/developers/docs
└── Settings                                   /app/settings/organization, /app/settings/whatsapp, /app/settings/team,
                                               /app/settings/compliance (opt-out keywords, approvals, export policy),
                                               /app/settings/audit, /app/settings/data (export, deletion)
Account (any org)                              /account/profile, /account/security (password, MFA, sessions), /account/notifications
```

### 2.3 Platform admin sitemap

```
/admin
├── Tenants            /admin/tenants, /admin/tenants/{id} (overview, usage, wallet, numbers, health, suspend)
├── Pricing            /admin/pricing (versions list), /admin/pricing/{id} (verify, activate)
├── Plans & flags      /admin/plans, /admin/flags
├── Billing ops        /admin/refunds, /admin/adjustments, /admin/reconciliation
├── Operations         /admin/ops (queues, DLQ, webhook backlog, provider errors)
├── Break-glass        /admin/break-glass (active grants, request access)
├── Audit              /admin/audit
└── Branding           /admin/branding
```

## 3. Navigation

### 3.1 Layout
- **Desktop (≥ 1024 px):** left sidebar (collapsible to icons) + top bar. Top bar: org switcher, global search (contacts and conversations the role may see), notifications bell, wallet chip (balance, roles with wallet view), help, avatar menu.
- **Tablet (768–1023 px):** sidebar collapsed to icons by default.
- **Mobile (< 768 px):** top bar with menu button opening a drawer; inbox uses a single-pane list → conversation flow; tables become stacked cards.
- **Global banners** stack under the top bar, most severe first: org suspended, organization scheduled for deletion (owner: "Cancel deletion"), subscription past due / suspended, outstanding balance, number restricted/disconnected, low balance, environment notice ("Test mode: messages go to the simulator"; PLAT-004).

### 3.2 Sidebar by role (✓ visible)

| Item | OWN | ADM | MKT | SUP | DEV | BIL |
|---|---|---|---|---|---|---|
| Overview | ✓ | ✓ | ✓ | ✓ (inbox metrics) | ✓ (minimal) | ✓ |
| Inbox | ✓ | ✓ | | ✓ | | |
| Contacts | ✓ | ✓ | ✓ | ✓ (limited) | | |
| Templates | ✓ | ✓ | ✓ | ✓ (view) | ✓ (view) | |
| Campaigns | ✓ | ✓ | ✓ | | | ✓ (cost view) |
| Automations (R2) | ✓ | ✓ | ✓ | ✓ (view) | ✓ (view) | |
| Media | ✓ | ✓ | ✓ | ✓ (limited) | | |
| Reports | ✓ | ✓ | ✓ | ✓ (inbox) | | ✓ |
| Billing | ✓ | ✓ (view) | ✓ (balance only) | | ✓ (balance only) | ✓ |
| Developers (R2) | ✓ | ✓ | | | ✓ | |
| Settings | ✓ | ✓ | view only (org, WhatsApp, team list) | view only (org, WhatsApp, team list) | view only (org, WhatsApp, team list) | view only (org, WhatsApp, team list) |

Derived mechanically from PERMISSION_MATRIX; the UI reads the same matrix data as the server (`authz/matrix.ts`) so they cannot drift. UI hiding is cosmetic; the server enforces (SEC-001).

## 4. Global patterns

### 4.1 Page states (every data view defines all of them)

| State | Pattern |
|---|---|
| Loading | Skeletons matching the final layout (no layout shift, NFR-008); spinners only inside buttons |
| Empty (first use) | Illustration-free short explanation + primary action ("Import contacts") + link to help |
| Empty (filtered) | "No results for these filters" + clear-filters action |
| Error (recoverable) | Inline alert with what failed, a retry action and the request ID (for support) |
| Error (dependency down) | "Temporarily unavailable" with what still works (e.g. "Messages are saved and will send when the service recovers", FS-31) |
| Forbidden (403) | "You don't have access to this. Ask an owner or admin." + who to ask |
| Not found (404) | Same page for missing and other-tenant objects |
| Disabled | Control disabled + visible reason text + fix link |
| Success | Toast for small actions; inline confirmation panel for money and launches (with link to the record) |
| Partial | Counts per outcome (e.g. import: 950 imported, 30 invalid, 20 duplicates + download report) |
| Stale/realtime | "New messages" pill in lists; "Updated 5 s ago" on live campaign counters; reconnecting indicator for SSE |

### 4.2 Status vocabulary (single source in `shared-types`, same words everywhere)

| Domain | System state → label (badge tone) |
|---|---|
| Message | queued → Queued (neutral) · submitted → Accepted by WhatsApp (info) · sent → Sent (info) · delivered → Delivered (success) · read → Read (success) · failed → Failed (danger, with reason) · unknown → **Outcome unknown** (warning, "We're confirming with WhatsApp") · failed_unreconciled → **Not confirmed** (warning, "Not charged so far. If WhatsApp later confirms delivery, it will be charged.") |
| Campaign | draft → Draft · pending_approval → Waiting for approval · approved → Approved · scheduled → Scheduled (with time + timezone) · paused before start → Paused (scheduled) · (display-only, while the launch job holds the launch lock; not an SM-001 state) → Preparing · running → Sending · paused → Paused (with reason) · completed → Completed, settling charges · financially_closed → Closed (completed / cancelled / failed, showing the prior outcome) · cancelled → Cancelled, settling charges (until financially closed) · failed → Failed · failed_insufficient_funds → Not started: insufficient balance · failed_missed → Not started: missed start time |
| Template | draft · pending → In review · approved · rejected (reason) · paused · disabled · category changed (TPL-008 notice) |
| Payment order (SM-005) | created / attempted → Awaiting payment · paid → Payment received, processing · credited → **Credited** (recharge) or **Subscription activated** (subscription order) · expired → Expired · failed → Failed |
| Payment (SM-009) | created / authorized → Awaiting confirmation (never shown as success) · captured → Payment received · failed → Failed · refund_pending → Refund in progress · partially_refunded → Partly refunded · refunded → Refunded · disputed → Disputed by your bank · won → Dispute closed in your favour (returns to prior label) · lost → Dispute lost (charged back) |
| Subscription | pending_payment → Payment required · active → Active (plus "Cancels on DD-MM-YYYY" when cancel at period end is set) · past_due → Payment overdue (grace ends DD-MM-YYYY) · suspended → Suspended · cancelled → Cancelled |
| Media | pending_upload → Uploading · expired → Upload not completed · quarantined/scanning → Checking file · available → Ready · rejected → Rejected (reason) · deleted → Deleted |
| Membership / invitation | invited → Invitation sent · active → Active · suspended → Suspended · removed → Removed · expired → Invitation expired · revoked → Invitation revoked |
| Organization | active · suspended → Suspended (banner) · pending_deletion → Scheduled for deletion on DD-MM-YYYY (banner with "Cancel deletion" for owner) |
| Number | connected · restricted (reason) · disconnected; quality: High/Medium/Low/Unknown |

Colour is never the only signal: each badge has text and an icon (ACCESSIBILITY_PLAN §3). In compact places (message ticks, list rows) success states may use icons with accessible names, but **non-success states (Failed, Outcome unknown, Not confirmed, warnings) always show visible text**, because touch devices have no hover.

### 4.3 Money display (ADR-010)
- Format `₹1,00,000.00` (en-IN). Integers from the API are converted only for display.
- Wallet chip and wallet page show four amounts with plain-language names: **Available**, **Reserved for sending**, **On hold** (refunds/disputes), **Amount owed** (outstanding; only shown when > 0, red banner, "Sending is paused until this is cleared").
- Estimates: "Estimated cost ₹2,464.00 from your credits · price list of 01-01-2027" with an info popover explaining reservation and settlement. Message prices are paid from credits; no GST is added when credits are spent.
- GST is shown separately only where money is paid (recharge, subscription; BR-023), with the placeholder rate clearly marked in non-production builds. The exact wording of tax statements on estimates and receipts ("GST was applied at recharge" or other) is **NEEDS LEGAL REVIEW** (U-02) and kept in one message catalogue entry so it can change without redesign.

### 4.4 Time display
- All times in the org timezone with the zone abbreviation on scheduling screens: "05-12-2026 10:00 IST". Relative times ("3 min ago") in lists, absolute time on hover/focus and in details.
- Scheduling inputs show the org timezone and reject times less than 5 minutes ahead (CAM-011).

### 4.5 Confirmation and re-authentication

| Level | When | Pattern |
|---|---|---|
| Simple confirm | Pause campaign, resolve conversation, delete draft | Dialog with consequence sentence + primary action named for the action ("Pause campaign") |
| Money confirm | Launch campaign, send billable message from inbox, recharge, test send | Summary panel: recipients, estimate, balance after reservation, pricing date; checkbox not required; button "Reserve ₹X and launch" |
| Destructive confirm | Cancel campaign, delete template/media/contact, remove member, erase contact | Dialog listing what is lost and what cannot be undone ("Messages already sent cannot be recalled", BR-021); type the name for erase and org deletion |
| Re-auth | Exactly the AUTH-010 list (ownership transfer, org deletion, granting owner/admin/billing_manager/developer, MFA reset, email change, wallet adjustment, refund, pricing activation, API key creation, webhook secret rotation, **tenant** data export (not contact or report exports), break-glass, number disconnect) | Modal asking password + TOTP; valid 5 min; the original action continues after success |

### 4.6 Forms
- Labels always visible (no placeholder-only labels); required fields marked with text "(required)".
- Validation on blur and submit; error summary at the top on submit with links to fields; server errors mapped to fields by `details`.
- Autosave for drafts (campaigns, templates) with "Saved 10 s ago" indicator (CAM-001).
- Idempotency: submit buttons disable while pending and the client sends an `Idempotency-Key` per user action (MSG-007).

### 4.7 Tables and lists
- Cursor pagination with "Load more" (no total counts where expensive; counts shown when cheap).
- Column sort where indexed; filters as chips; saved filter in URL query (bookmarkable, no tenant data in URL).
- Bulk actions only where specified (contacts: tag, add to group, delete; R2 inbox bulk).
- Mobile: rows become cards showing the 3 most important fields.

### 4.8 Notifications
- In-app centre (NOTIF-002) and toasts; email for account events (NOTIF-001). Notification types link to the affected record.

## 5. Screen specifications (Release 1)

Format per screen: route · roles · purpose · content · primary actions · states/edge cases · requirements. Wireframes for key screens in [WIREFRAMES.md](WIREFRAMES.md).

### 5.1 Public and authentication

| Screen | Spec |
|---|---|
| Landing `/` | Brand-configurable hero, feature list, pricing summary (₹1,999/month excl. GST, configurable content), CTA "Start". Legal links marked NEEDS LEGAL REVIEW in non-production. noindex for private pages. (PLAT-005) |
| Sign up `/signup` | Name, email, password (min 12, strength hint, show/hide), terms checkbox. Neutral success: "If this email can be used, we've sent a verification link" (AUTH-003). |
| Verify email | Success / expired / already used states; resend with rate-limit message. |
| Log in `/login` | Email, password; generic error "Email or password is incorrect"; lockout message without revealing account existence; link to reset. Then MFA step if enrolled. |
| MFA enrol `/mfa/setup` | QR + manual key, 6-digit verify, then recovery codes shown once with copy/download and "I saved these" confirmation (AUTH-005). Mandatory for privileged roles before any other page (AUTH-004). |
| MFA challenge | 6-digit code with paste support; "Use a recovery code" link. |
| Forgot / reset password | Neutral response; reset form; "All other sessions were signed out" confirmation (AUTH-006). |
| Invitation `/invite/{token}` | Shows org name and role; accept (log in or sign up with the invited email); expired/revoked states (TEN-003). |

### 5.2 Onboarding `/onboarding` (J1, TEN-011)
Stepper with persistent checklist (also shown as a card on the Overview until complete): 1) Organization details (name, country default India, timezone default Asia/Kolkata, contact email) → 2) Subscription (plan card ₹1,999/month excl. GST, pay via Razorpay test checkout; status polling: "Payment received, activating…") → 3) Connect WhatsApp (see 5.10) → 4) Import contacts → 5) Create first template → 6) First campaign. Steps 4–6 can be skipped and resumed. Test-mode banner throughout.

### 5.3 Overview `/app` (REPORT-001)
- Period selector (Today, 7 days, 30 days, custom) in org timezone.
- KPI tiles: Sent, Delivered, Read, Failed, **Outcome unknown** (separate, never merged into delivered), Spend (settled) and Reserved.
- Wallet card (roles with view): Available, Reserved, owed banner if any, "Recharge" (OWN/BIL).
- Active campaigns list with progress bars and state badges.
- Number health card: status, quality, messaging limit (portfolio), with explanation links.
- Onboarding checklist card until complete. Support agents see inbox metrics instead (open, unassigned, my assigned).

### 5.4 Shared inbox `/app/inbox` (J6, INBOX-*)
- **Three-pane desktop:** conversation list (filters: Open / Pending / Resolved, Assigned to me / Unassigned / All; search) · conversation thread · contact side panel (consent per scope, opt-out badge, tags, notes, assignment).
- **List item:** contact name and phone (support agents may see contacts that are in conversations, PERMISSION_MATRIX), last message preview, time, unread count, assignee avatar, **window timer** ("Window open: 3 h 12 m left" / "Window closed").
- **Thread:** messages grouped by day; outbound status ticks with text labels on focus/hover; failed messages show reason and a "Retry as new message" only for definitively failed ones (never for unknown); internal notes visually distinct (yellow surface, "Internal note — not sent to customer", INBOX-005); system events (assigned, resolved, opted out) inline.
- **Composer:** Reply / Internal note toggle (clearly labelled, note mode changes the composer surface colour). When the window is open: text, emoji, attach (library or upload), quick replies (`/` shortcut). When closed: text input disabled with the reason, "Send template" button opening a template picker with variable form and preview.
- **Inbox cost pattern (single pattern, BILL-029):** every send shows an inline estimate next to the Send button before sending: free-form replies "Up to ₹0.xx from credits (often free within WhatsApp's monthly allowance)"; templates "₹0.88 from credits". The Send button reads "Send" (no extra dialog) because amounts are small and the estimate is already visible; the money-confirm dialog (§4.5) is used only for campaign launches, test sends and recharges.
- **Disabled send reasons** (each as visible text + fix link where the role can act): org suspended; subscription payment required / suspended (BR-011); WhatsApp number disconnected or restricted; amount owed > 0; insufficient available balance; outside the window (templates only); template not allowed for this contact (below); live mode off in this environment (simulator note instead).
- **Opt-out and consent awareness (INBOX-008, §4.1):** banner in thread when the contact opted out: "This contact opted out. You can reply only after they message you." The template picker evaluates SRS §4.1 **per template category scope**: templates whose scope is opted out, suppressed or without opt-in (marketing and utility alike) are shown disabled with the reason ("No utility consent recorded"); authentication templates are not offered in the inbox (contact-requested OTP is an R2 API flow) and never to BSUID-only contacts. The same filter applies to "Send template" from the contact profile (MSG-009).
- **Assignment by role:** owners/admins see "Assign to…" (any agent); support agents see only "Assign to me" / "Unassign" (PERMISSION_MATRIX).
- **Quick replies management (INBOX-006, Should):** `/app/inbox/quick-replies`: list, create, edit, delete (OWN/ADM); support agents can search and use them only.
- **Collision awareness (Should):** "Priya is viewing" / "Priya replied 1 min ago" indicator (INBOX-010).
- **Realtime:** new messages appear without reload (SSE); connection lost → small "Reconnecting…" status; fallback polling.
- **Mobile:** list → thread navigation, contact panel as a sheet.
- **Empty states:** no conversations yet (explain that messages appear when customers write), no WhatsApp number connected (link to settings for OWN/ADM).

### 5.5 Contacts (J3, CRM-*)
- **List:** search (phone prefix, name), filter by tag, group, consent status, created date, last inbound; columns: name, phone (or "WhatsApp user ID only" badge for BSUID-only contacts, CRM-016), tags, consent summary icons per scope, last inbound. Bulk: add tag, add to group, delete (OWN/ADM/MKT).
- **Create/edit:** phone with country selector defaulting to org country, E.164 preview and validation message; name; email; language; custom fields; tags. Duplicate phone → message with link to the existing contact (409, CRM-002).
- **Detail:** profile, consent history timeline (scope, status, source, actor, evidence), "Record consent" and "Record opt-out" actions (OWN/ADM/MKT; SUP opt-out and customer-stated opt-in), conversations, campaign history, "Send template" (MSG-009; roles OWN/ADM/MKT/SUP per the PERMISSION_MATRIX row added in CR-005; template list filtered per §4.1 as in 5.4). "Erase contact" in a danger zone (OWN/ADM), typed confirmation, explains what is kept (hashed opt-out, minimal consent evidence).
- **Import wizard** (async, CRM-003/005): 1) Upload CSV (≤ 10 MB, drag-and-drop; file type and size checked) → 2) Map columns (auto-detect phone/name; custom fields; preview first 5 rows) → 3) **Consent declaration** (source, scopes, date, or map a consent column; warning that rows without consent are ineligible for business-initiated messages) → 4) Duplicate policy (skip / update) → 5) Preview counts (valid, invalid, in-file duplicates, existing, over quota → blocking error before commit) → 6) Confirm → progress page with live counts → summary + "Download error report" (available 7 days).
- **Export** (CRM-012): async; notification when ready; link valid 15 minutes; marketers only when the org setting allows (D-027).
- **Groups and segments:** segment builder with AND-combined filter rows (field, operator, value) and live preview count (CRM-006).

### 5.6 Templates (J4, TPL-*)
- **List:** name, language, category (requested and provider-assigned if different), status badge, last updated; filter by status/category.
- **Editor:** two columns: form (name, category, language, header type, body with `{{1}}` variable insertion, footer, buttons) and live **WhatsApp-style preview** with sample values (TPL-002); character counters from configured limits (header 60, body 1,024, footer 60, buttons ≤ 10, PROVIDER_FACTS M5, loaded from `provider_limits`); validation messages inline; header media picker from the library (TPL-005).
- Category guidance panel: plain-language description of marketing/utility/authentication and a note that the provider may reassign the category.
- **Submit:** confirmation; status moves to In review; rejected → reason shown with "Edit and resubmit".
- **Category changed notice** (TPL-008): banner on the template and on affected campaigns: "WhatsApp changed this template to Marketing on 03-12-2026. Campaigns using it are paused. Marketing consent is now required and the price changed."
- **Delete:** blocked with a list of scheduled/running campaigns using it (TPL-007).
- **Imported templates (TPL-006, Should):** templates synced from the WABA show a "Synced from WhatsApp (read-only)" badge; "Edit as new draft" creates an editable copy.

### 5.7 Campaigns (J5, CAM-*)
- **List:** name, state badge, number, template, scheduled/started time, progress (sent/delivered), reserved vs settled amount; filters by state.
- **Wizard** (`/app/campaigns/new`, autosaved draft): 
  1. *Setup:* name, WhatsApp number, template (approved only; non-approved shown disabled with reason).
  2. *Audience:* choose segments, groups, tags or selected contacts; live total count.
  3. *Content:* variable mapping per placeholder (contact field / custom field / static, with fallback) and header media; preview with a sample recipient (CAM-015).
  4. *Review & cost:* **eligibility breakdown** (eligible; excluded by reason: no consent for category, opted out, suppressed, invalid, duplicate, missing variable, BSUID-only for authentication, quota) with "Download excluded list"; **cost estimate** (eligible × price, pricing version date, excl. GST), **available balance and shortfall** with "Recharge" link (CAM-002/003).
  5. *Schedule:* send now or schedule (date/time in org timezone, ≥ 5 min ahead).
  6. *Approval* (when enabled): "Submit for approval" instead of launch; approver sees the same review page with Approve / Reject (comment) (CAM-004).
- **Shortfall handling (CAM-006):** with "Send now", a shortfall blocks launch ("Recharge or reduce the audience"); for a scheduled start or approval submission it is a warning only ("Funds are reserved at the start time; if the balance is still short then, the campaign will not start").
- **Launch confirmation:** "Reserve ₹2,464.00 and start sending to 2,800 contacts? Messages that are sent cannot be recalled." (BR-021).
- **Paused-campaign warnings:** 48 h before the CAM-017 auto-cancel, a banner and notification: "This campaign will be cancelled on DD-MM-YYYY HH:MM IST and its unused reservation returned. Resume or cancel now."
- **Resume after template category change (TPL-008):** resume opens a review panel: new category, eligibility recomputed (newly excluded counts), old vs new price per message, additional amount to reserve and shortfall; "Re-price and resume" (progress shown while re-pricing runs; insufficient funds keep the campaign paused with "Re-pricing needs ₹X more").
- **Role gating:** OWN/ADM/MKT see edit/launch actions (MKT launch only if approved or approval disabled); approvers (OWN/ADM) see Approve/Reject; billing managers see campaigns read-only with costs and no action buttons. After confirm: state "Preparing" (202 launch job) → "Sending".
- **Live view / report** (`/app/campaigns/{id}`): progress bar and counters updated ≤ 5 s (CAM-007). Counters are **mutually exclusive current states** of the snapshot recipients and always add up to the snapshot total shown beside them: excluded, queued (not yet sent), accepted by WhatsApp, sent, delivered, read, failed, **outcome unknown**, not confirmed; money panel: reserved, settled, released, "still held for messages awaiting confirmation"; actions Pause / Resume / Cancel with confirmations; pause reason banner (e.g. "Paused: subscription payment overdue", "Paused: template category changed", "Paused: daily sending limit reached, resumes tomorrow 00:00 IST"). After completion: "Completed — settling charges (412 messages awaiting delivery confirmation)" until financially closed. Export CSV (REPORT-002). Failure breakdown by reason.
- **Scheduled campaign:** shows start time + timezone, "Edit" (returns to draft) and "Cancel"; warning that funds are reserved at start time and the campaign will not start if the balance is insufficient (CAM-006).
- **Test send (Should):** up to 5 org members' verified numbers, shows cost.

### 5.7a Reports `/app/reports` (REPORT-001…005)
- **Tabs:** Overview (same KPIs as 5.3 for a chosen period), **Usage & spend** (REPORT-003: by day and by category; columns: messages, settled amount, reserved (still held) amount; stacked bar chart with a data-table alternative and text summary), **Campaigns** (list with per-campaign outcome counts and spend), **Inbox** (open, resolved, first-response time; the only tab support agents see).
- Period and timezone selector; all figures from authoritative records; "Outcome unknown" and pending always separate (REPORT-005); localisation per REPORT-004.
- **Export CSV** (REPORT-002): OWN/ADM/MKT all report types; BIL spend reports only; SUP none; async for large exports, audited, CSV-injection safe.
- States: empty period ("No messages in this period"), loading skeletons, partial data notice while archives are queried.

### 5.8 Media library `/app/media` (MEDIA-*)
- Grid/list toggle; filters by category, type, status; usage references ("Used by 2 templates").
- **Upload:** drag-and-drop or picker; category select; client-side pre-check of type/size against category and WhatsApp limits (images 5 MB, audio/video 16 MB, documents 100 MB); progress bar; then status "Checking file" (quarantine/scan) → "Ready" or "Rejected: file type does not match its content". Never shows a preview of unscanned files (BR-026).
- Preview modal for ready assets (images, video, audio player, document icon + download via authorized route).
- Delete with reference check (blocked list) (MEDIA-010). Owners/admins can delete any asset; marketers only assets they uploaded (others show the delete action disabled with the reason); support agents cannot delete.
- Storage quota bar (MEDIA-009).

### 5.9 Billing (J7, J8, BILL-*)
- **Wallet `/app/billing`:** four balances with explanations, low-balance threshold setting (OWN/BIL), "Recharge" button, recent ledger entries, banners for owed amounts and holds.
- **Recharge `/app/billing/recharge`:** amount input (₹, min ₹500, max configurable) with quick picks (₹500, ₹1,000, ₹5,000); summary: credit amount, GST (rate from config, marked provisional), total payable; "Pay ₹X" opens Razorpay Checkout (test mode badge). Result page polls the order: "Payment received, crediting…" → "₹X credited" (or "We're confirming your payment. This can take a few minutes; you don't need to pay again." for delayed confirmation, FS-03). Never shows success before `credited`.
- **Ledger `/app/billing/ledger`:** table with date, type (plain names: Recharge, Reserved for campaign X, Released, Charged for messages, Refund, Adjustment…), amount (+/−), available after, reference link; filters; export CSV (BILL-018).
- **Subscription:** plan, status badge, current period, next renewal date, "Pay renewal" (creates renewal order, ADR-009), reminders, cancel (owner, effective at period end, with consequences listed: sending stops at period end; wallet balance handling per policy, BILL-028).
- **Payments:** orders/payments with statuses; receipt download (non-tax receipt in R1, BILL-026); refund request form (OWN/BIL) choosing the original payment and showing: refundable from wallet (min of unreserved available and that payment's remaining credit amount; none while an amount is owed), the proportional GST that would be refunded with it, and the total refund to the payment method, marked NEEDS LEGAL REVIEW (BILL-019).
- **Role gating on billing pages:** Recharge, low-balance threshold and refund request are visible only to OWN/BIL; admins see the wallet and ledger read-only; marketers and developers see balance only (chip); subscription cancel is owner-only.

### 5.10 Settings
- **Organization:** name, timezone, default country code, logo (public category upload), business hours (Should) (TEN-008).
- **WhatsApp `/app/settings/whatsapp`:** connect button (Embedded Signup in Meta mode; simulator flow in mock mode, clearly labelled); connected number card: display number, verified name, status, quality, portfolio messaging limit, throughput, last synced, "Sync now"; disconnect (re-auth, consequences: running and scheduled campaigns pause) (WA-003/009/010).
- **Team:** members table (name, email, role, status, MFA status, last active); invite (email + role; role options limited by TEN-004: admins see only Marketer and Support agent); change role/suspend/remove with the same restrictions; pending invitations with resend/revoke; ownership transfer (owner, re-auth) (TEN-003…006).
- **Team, member actions (AUTH-012):** owners see "Reset MFA" for other members (re-auth; member must re-enrol at next login). An owner who lost MFA uses recovery codes or contacts platform support (admin procedure with a 24 h delay, shown in 5.11).
- **Security policy (owner, AUTH-004):** "Require MFA for all members" toggle with the count of members who will be forced to enrol.
- **Custom fields:** create (OWN/ADM/MKT), delete only OWN/ADM (shown disabled with the reason for marketers).
- **Read-only settings for other roles:** marketers, support agents, developers and billing managers can open Organization and WhatsApp settings in view-only mode (no edit controls), matching the 👁 cells in PERMISSION_MATRIX.
- **Compliance:** opt-out and opt-in keywords (defaults STOP, UNSUBSCRIBE / START), optional opt-out confirmation reply, campaign approval on/off, marketer export permission (owner only) (CRM-009, CAM-004, U-19).
- **Audit log:** filterable list (actor, action, target, date), export (OWN/ADM) (AUDIT-002).
- **Data:** tenant export (owner, re-auth, PRIV-005, Should), organization deletion (owner, re-auth, 30-day pending period with cancel, blocked reasons listed: amount owed, open dispute, open reservations) (TEN-010, BILL-028).
- **Account:** profile, password change, MFA (regenerate recovery codes), active sessions with revoke, email change flow (AUTH-011), notification preferences, **delete my account** (AUTH-014, Should; blocked with an explanation while the user is the sole owner of any org).

### 5.11 Platform admin `/admin` (ADMIN-*)
- Distinct visual frame (dark header with "Platform admin" label) so admins always know they are in the privileged area; 30-minute idle timeout warning (AUTH-009).
- **Tenants:** list with status, plan, subscription, balances, numbers, health flags; detail tabs: overview, usage, wallet (balances, ledger metadata), numbers, members (metadata only), audit; actions: suspend/reactivate (reason required).
- **No content by default:** message bodies and contact details are hidden; "Request break-glass access" form (scope, reason, ticket, re-auth) creates a time-limited grant with a visible countdown banner; owner is notified (ADMIN-009, LLD §4).
- **Pricing versions:** list by scope with status (draft, verified, retired) and effective dates; editor with rate table (category × market, provider cost in source currency, FX rate, source, date), markup, scope, source URL and retrieval date (required), below-cost warnings needing a reason; "Verify & activate" with re-auth and a preview of the tenant price per category (BILL-022/025). Synthetic versions labelled "Synthetic: dev/test only".
- **Refunds and adjustments:** queue with request details, refundable amount checks, approve/reject with reason; adjustments with reason + ticket + re-auth; dual-approval status when above threshold (BILL-019/020).
- **Reconciliation:** cases list (kind, tenant, expected vs actual, age), detail with notes and resolution actions (ADMIN-007).
- **Operations:** queue depths, DLQ counts with replay, webhook backlog, provider error rates, Razorpay webhook failure alert (ADMIN-008).
- **Owner MFA reset (AUTH-012):** tenant detail action "Reset owner MFA" requiring an identity-verification checklist, reason, re-auth; shows "Takes effect on DD-MM-YYYY HH:MM (24 h delay); owner notified by email; can be cancelled until then".
- **Plans, flags, branding:** forms with audit trail.

### 5.12 Error and system pages
404, 403, 500 (with request ID), maintenance, "Organization suspended" (read-only + billing access, TEN-009), session expired (return to the same page after login).

## 6. Release 2 screens (summary; detailed before R2 build)

| Area | Key UX points |
|---|---|
| Automations (AUTO-*) | React Flow canvas with node palette, inspector panel, validation panel listing errors with "go to node"; draft vs published version banner; run logs table with step timeline; **keyboard-accessible alternative**: an outline/list view of nodes and connections that supports add, connect and edit without a pointer (NFR-009) |
| Developers (API-*, HOOK-*) | API keys (create with scopes limited by role, secret shown once with copy, rotate, revoke, last used, flagged keys needing re-own); webhook endpoints (URL, events, secret shown once, delivery log, redeliver); API docs rendered from OpenAPI |
| Invoices (INV-001) | List and PDF download via authorized route; credit notes |
| Advanced inbox (INBOX-020) | Labels, SLA timers, bulk actions |
| Advanced analytics (REPORT-010/011) | Funnels, comparisons, scheduled exports |

## 7. Journey coverage

| Journey | Screens |
|---|---|
| J1 Sign-up and onboarding | 5.1, 5.2 |
| J2 Connect WhatsApp | 5.2 step 3, 5.10 WhatsApp |
| J3 Import contacts | 5.5 import wizard |
| J4 Template lifecycle | 5.6 |
| J5 Campaign | 5.7 |
| J6 Inbox | 5.4 |
| J7 Recharge | 5.9 recharge |
| J8 Renewal / past due | 5.9 subscription, global banners §3.1 |
| J9 Pricing update | 5.11 pricing |
| J10 Refund / adjustment | 5.9 refund request, 5.11 refunds/adjustments |
| J11, J12 (R2) | §6 |

## 8. Usability validation plan

- Phase 3: this spec + wireframes reviewed by the project owner (you) and an independent UX/accessibility reviewer agent.
- Phase 5: each feature's acceptance includes its state matrix (§4.1) and an axe scan.
- Phase 7: moderated walkthroughs of J1–J8 with 3–5 representative users if available (CONFIRM WITH CLIENT who can participate); task success, time on task and error counts recorded; issues triaged before release.

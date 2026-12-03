# Spectra Connect — Product Requirements Document (PRD)

| Field | Value |
|---|---|
| Version | 1.0 (Gate 1 approved) |
| Date | 02-12-2026 |
| Status | **Approved at Gate 1 (02-12-2026), D-022…D-027** |
| Owner | Spectra Technologies (project owner) |
| Related | [SRS](SRS.md) · [Permission matrix](PERMISSION_MATRIX.md) · [Traceability](../../project-management/REQUIREMENTS_MATRIX.md) · [Phase 0 decisions](../decisions/PHASE0_DECISIONS.md) |

Markers: **[VERIFY]** = external provider fact to confirm from official docs before the dependent design or production use. **[NEEDS LEGAL REVIEW]** = needs a qualified legal or tax opinion. **[PROVISIONAL]** = business default that can change.

---

## 1. Vision

Spectra Connect gives Indian businesses one compliant place to run their WhatsApp customer communication: broadcast campaigns, a shared support inbox, automation and developer APIs. They pay a single monthly subscription plus prepaid messaging credits, all billed by Spectra (partner-managed billing).

## 2. Problem and background

SMBs, ecommerce brands and support teams want WhatsApp's reach. Using the Meta Cloud API directly means handling onboarding, template approval, consent rules, rate and quality limits, webhooks and per-message pricing themselves. Existing products (WATI, Interakt, AiSensy) prove the demand. Spectra Connect aims to match their core value while emphasizing **billing transparency**, **strict consent enforcement** and **tenant data isolation**.

## 3. Goals, non-goals and success metrics

**Goals (MVP)**
- G1: A business can sign up, connect a WhatsApp number through an official Meta mechanism, import consented contacts, get templates approved and run a campaign end to end.
- G2: Every billable message is reserved, settled exactly once and reconcilable to the ledger.
- G3: No organization can read or affect another organization's data.
- G4: Messaging respects consent, opt-out, template approval, the customer-service window and provider limits.

**Non-goals (MVP):** unofficial WhatsApp Web automation, unsolicited messaging, SMS/email/omnichannel, AI features or LLM inference, customer-managed Meta billing, Shopify/WooCommerce integrations, reseller white-label.

**Success metrics (verification-based, not commercial forecasts)**

| ID | Metric | Evidence required |
|---|---|---|
| SM-1 | End-to-end messaging verified | Mock provider in CI; Meta test number in sandbox (Phase 6, with approval) |
| SM-2 | Zero cross-tenant leakage | Automated tenant × role × resource × action suite passes; security review |
| SM-3 | Wallet reconciles | Ledger sum = materialized balance; payments = credits; settlements = billable events, under concurrency and duplicate-event tests |
| SM-4 | Reproducible campaigns and automation | Crash/restart tests show no duplicate or lost sends |
| SM-5 | Performance targets met | Load tests against SRS §9 NFR targets |

## 4. Users and personas

| Role (system ID) | Persona | Primary needs |
|---|---|---|
| `platform_super_admin` | Spectra operations staff | Manage tenants, plans, pricing versions, reconciliation, incidents, refunds and adjustments. Fully audited. |
| `organization_owner` | Business founder or manager | Sign up, subscribe, connect WhatsApp, manage team, owns billing and data. |
| `organization_admin` | Operations lead | Manage marketer and support-agent members, settings, templates, campaigns and inbox. |
| `marketer` | Marketing executive | Contacts, segments, templates and campaigns; sees cost estimates. |
| `support_agent` | Support staff | Shared inbox: reply, assign, notes, record opt-outs. |
| `developer` | Integration engineer | API keys, webhooks and API docs (Release 2). |
| `billing_manager` | Accounts staff | Subscription, recharge, ledger, payment history and invoices. |

End customers (contacts) have no login. They interact only through WhatsApp. The full permission matrix is in [PERMISSION_MATRIX.md](PERMISSION_MATRIX.md).

## 5. Scope

### 5.1 Release 1: Core SaaS and WhatsApp messaging (approved D-010)
Authentication and MFA · multi-tenant organizations · invitations and RBAC · onboarding · WhatsApp connection (mock + Meta Cloud API adapters) · contacts, CSV import, tags, segments · consent and opt-out · templates · 1:1 send and receive · campaigns (bulk, scheduled) with delivery tracking · basic shared inbox · subscription · prepaid wallet (ledger, reservations, settlement) · Razorpay test-mode payments · Cloudinary media · basic reporting · super-admin panel · audit logs · security controls.

### 5.2 Release 2: Automation and developer platform
React Flow builder · workflow engine (keyword triggers, conditions, delays, auto-replies, handover, HTTP nodes) · developer API keys · public REST API · OTP · transactional messaging API · outbound webhooks · advanced analytics and reporting · invoice management · advanced inbox.

### 5.3 Production gates that apply regardless of release
- **PG-1:** Partner-managed billing eligibility verified (B2). Production sending with platform billing stays blocked until then.
- **PG-2:** Legally required tax invoicing complete before accepting real customer payments (D-010). [NEEDS LEGAL REVIEW]
- **PG-3:** Meta pricing version verified against the official rate card before enabling production billing (D-006).
- **PG-4:** Legal treatment of prepaid credits, terms, privacy policy and refund policy reviewed. [NEEDS LEGAL REVIEW]
- **PG-5:** Real message sends, real payments and public exposure each need explicit approval.

### 5.4 Future (out of MVP)
Multiple numbers per org (the data model supports it; feature-flagged), advanced segmentation, custom reports, Shopify, WooCommerce, AI chatbot, reseller white-label, SMS and email channels.

## 6. Commercial model [PROVISIONAL except the subscription amount]

| Item | Value |
|---|---|
| Subscription | ₹1,999 per organization per month (intended). GST-exclusive [NEEDS LEGAL REVIEW]. |
| Messaging | Prepaid INR credits. Per-message price = verified provider cost (versioned, by category and market) + markup (fixed paise or percentage). |
| Minimum recharge | ₹500 (configurable) |
| Credit expiry | None automatically (provisional) |
| Transferability | Non-transferable between organizations. No cash-out except under the approved refund policy. |
| Refunds | Approved policy plus an audited admin workflow |
| Configuration | Plans, pricing versions, markup, minimums and thresholds are all configurable by authorized admins without code changes |

Meta prices are **never hardcoded**. Each pricing version records its official source and retrieval date (SRS BILL-022, BILL-025).

## 7. User journeys

**J1. Sign-up and onboarding (owner)**
Register, verify email, enroll MFA, create the organization (name, timezone, default country), then follow the onboarding checklist: subscribe (test mode), connect WhatsApp, import contacts, create first template, first campaign.

**J2. Connect WhatsApp (owner/admin)**
Start the official Meta onboarding (Embedded Signup or partner flow [VERIFY eligibility]). The platform receives the WABA and phone-number identifiers, encrypts and stores the credentials, verifies the number isn't connected to another org, and subscribes the webhooks. The number then shows as connected along with its quality and limit status. In dev/test the mock provider simulates this.

**J3. Import contacts (marketer)**
Upload a CSV, map columns, declare the consent source, scope and date, then preview (valid, invalid, duplicate, existing). Confirm to start an async import, then view the summary and row-error report.

**J4. Template lifecycle (marketer)**
Create the template (category, language, components, variables), preview it and submit it to the provider. Its status moves from pending to approved or rejected (with reason), and is later synced if paused or disabled.

**J5. Campaign (marketer, approver)**
Create a draft (number, approved template, audience, variable mapping, media), see the eligibility breakdown and cost estimate, then optionally send it for approval. Launching (now or scheduled) freezes the recipient snapshot, reserves the full estimate and dispatches under rate limits. You can monitor live status and pause, resume or cancel. On completion, reservation lines for excluded, unsent or non-billable messages are released. Lines for submitted messages stay held until they are settled or reconciled, after which the campaign is `financially_closed`. The report shows the final counts.

**J6. Inbound and inbox (support agent)**
A customer messages the business. The webhook is verified, persisted and processed. The conversation appears in the inbox in real time. The agent assigns it, replies (free-form inside the service window, a template outside it), adds notes and resolves it. A "STOP" keyword opts the contact out immediately.

**J7. Recharge (billing manager)**
Enter an amount (≥ minimum) and the server creates a Razorpay order. The user pays in Razorpay Checkout (test mode). The server verifies the signature and capture, and the wallet is credited once, with a ledger entry and receipt.

**J8. Subscription renewal and past-due (owner/billing)**
Renewal reminder, then payment. If payment fails the subscription goes past_due (grace period, with a banner). When grace expires it is suspended: sending is blocked and billing stays accessible. Payment reactivates it.

**J9. Pricing update (super admin)**
Create a new pricing version (provider costs by category and market, markup, effective date, official source URL and retrieval date), mark it verified and activate it. Messages already reserved keep their snapshot price.

**J10. Refund or adjustment (super admin)**
Open the case, record the reason and ticket reference, re-authenticate with MFA, then create the compensating ledger entry (plus a Razorpay refund in test mode). Everything is audited and the tenant can see it in their ledger.

**J11. (R2) Automation**
Build a flow (keyword trigger, buttons, condition, delay, handover), validate it and publish a version. Inbound keywords trigger runs, which persist and resume after restarts, and run logs are available.

**J12. (R2) Developer OTP**
Create a scoped API key, call `POST /api/v1/otp/send` with an idempotency key (sent via an authentication template), then `POST /api/v1/otp/verify`. Codes are single-use with expiry and attempt limits.

## 8. Business workflows (state machines)

The authoritative transition tables are **SRS §3.16 (SM-001…SM-009)**, and any transition not listed there is rejected. The happy paths below are informative only.

```
Campaign:     draft → (pending_approval → approved) → scheduled → running → completed → financially_closed
Message:      queued → submitted → sent → delivered → read      (ambiguous → unknown → provider-reported state, or failed_unreconciled after the window)
Reservation:  per-message lines: held → settled | released | pending_reconciliation
Subscription: pending_payment → active → past_due → suspended → active (on payment)
Order:        created → attempted → paid → credited
Payment:      created → authorized → captured (→ refund_pending → partially_refunded / refunded; → disputed)
Media asset:  pending_upload → quarantined → scanning → available
Template:     draft → pending → approved
Membership:   invited → active ;  Organization: active → pending_deletion → deleted
```

## 9. User stories and acceptance criteria

Stories link to SRS requirement IDs, and each story's acceptance criteria are verified through the linked requirements' criteria. Format: *As a <role>, I want <goal> so that <benefit>.*

### Accounts and tenancy (R1)
| ID | Story | Acceptance criteria | Reqs |
|---|---|---|---|
| US-001 | As a business owner, I want to sign up and create my organization so that I can start using the platform. | (1) Email verification is required before creating an org. (2) The creator becomes `organization_owner`. (3) Org timezone defaults to Asia/Kolkata and currency to INR. (4) Onboarding checklist shown. | AUTH-001, AUTH-002, TEN-001, TEN-002, TEN-011 |
| US-002 | As a privileged user, I want MFA so that my account is protected. | (1) Privileged roles cannot reach protected pages until TOTP is enrolled and verified. (2) Recovery codes are shown once and are single-use. | AUTH-004, AUTH-005, AUTH-012 |
| US-003 | As an owner/admin, I want to invite teammates with a role so that they can collaborate. | (1) The invite expires and is revocable. (2) An admin can invite only marketer or support_agent roles. (3) Audited. | TEN-003, TEN-004, AUDIT-001 |
| US-004 | As an invitee, I want to accept an invitation so that I join the org. | (1) The token is single-use and email-bound. (2) Expired or revoked tokens are rejected with a neutral message. | TEN-003 |
| US-005 | As an owner, I want to change roles, remove members or transfer ownership so that access stays correct. | (1) At least one owner always exists. (2) Removal or privilege reduction revokes sessions within 60 s. (4) Nobody can change their own role. (3) Transfer requires re-auth + MFA. | TEN-004, TEN-005, TEN-006, AUTH-007 |
| US-006 | As a user, I want to reset my password and manage sessions so that I can recover access securely. | (1) Reset tokens are single-use with a TTL. (2) A reset revokes other sessions. (3) No account enumeration. | AUTH-003, AUTH-006, AUTH-007, AUTH-011, AUTH-014 |
| US-007 | As an owner, I want to manage org settings and request deletion so that the org reflects my business. | (1) Timezone, default country, logo, business hours. (2) Deletion has a grace period and is audited. | TEN-008, TEN-010 |

### WhatsApp connection (R1)
| ID | Story | Acceptance criteria | Reqs |
|---|---|---|---|
| US-010 | As an owner/admin, I want to connect my WhatsApp number through Meta's official flow so that I can message customers. | (1) A number or WABA can belong to only one org. (2) Credentials are encrypted and never shown. (3) The mock provider is used in dev/test. | WA-001, WA-003, WA-004, WA-005 |
| US-011 | As an owner/admin, I want to see number quality and messaging limits so that I avoid being blocked. | (1) Status synced from the provider. (2) Sending is limited or blocked per provider flags. | WA-009, WA-011 |
| US-012 | As an owner/admin, I want to disconnect or reconnect a number safely. | (1) Disconnect pauses dependent campaigns and keeps history. (2) Reconnect re-verifies ownership. | WA-010 |

### Contacts and consent (R1)
| ID | Story | Acceptance criteria | Reqs |
|---|---|---|---|
| US-020 | As a marketer, I want to add and edit contacts so that I can manage my audience. | (1) E.164 normalization using the org default country. (2) Duplicates rejected per org. (3) Quota enforced. | CRM-001, CRM-002, CRM-014 |
| US-021 | As a marketer, I want to import a CSV with preview so that bulk uploads are safe. | (1) Column mapping plus preview of valid, invalid and duplicate rows. (2) Consent declaration required for consented import. (3) Async import with a row-error report. | CRM-003, CRM-005 |
| US-022 | As a marketer, I want tags, groups and segments so that I can target campaigns. | Filters on tags, custom fields, consent and dates. Counts shown. | CRM-006, CRM-007 |
| US-023 | As a marketer, I want consent recorded with source, scope and time so that sends are compliant. | Append-only consent history. Marketing campaigns exclude contacts without marketing consent. | CRM-008, BR-006 |
| US-024 | As a contact (via WhatsApp) or an agent, I want opt-out honored immediately so that unwanted messages stop. | (1) STOP keywords suppress the contact. (2) Opt-out is rechecked before every send. (3) Re-opt-in only with new recorded consent. | CRM-009, CRM-010, CRM-011 |
| US-025 | As an owner/admin, I want to export contacts so that I own my data. | Tenant-scoped, CSV-injection safe, audited. | CRM-012, CRM-004 |
| US-026 | As an owner/admin, I want to delete a contact's personal data on request. | PII, message bodies and media removed immediately across all stores. Hashed suppression entry retained. Audited. | CRM-013, PRIV-006 |

### Templates (R1)
| ID | Story | Acceptance criteria | Reqs |
|---|---|---|---|
| US-030 | As a marketer, I want to create and preview templates so that they look right before submission. | Server validation of components and variables. Preview with sample values. | TPL-001, TPL-002, TPL-005 |
| US-031 | As a marketer, I want to submit templates and see their review status so that I know what's usable. | (1) Status synced. (2) Rejection reason shown. (3) Only approved templates are selectable for campaigns. | TPL-003, TPL-004, TPL-006, TPL-007 |

### Inbox and messaging (R1)
| ID | Story | Acceptance criteria | Reqs |
|---|---|---|---|
| US-040 | As a support agent, I want new customer messages to appear in real time so that I can respond quickly. | (1) Only members of the org receive updates. (2) Unread counts. (3) The window-remaining indicator is shown. | INBOX-001, INBOX-002, MSG-006, WA-006, WA-007 |
| US-041 | As a support agent, I want to reply with text, media or a template so that I can help customers. | (1) Free-form only inside the service window. (2) A template is required outside it. (3) The cost of billable messages is shown. (4) Double-submit does not double-send. | MSG-001, MSG-007, MSG-009, INBOX-003, INBOX-008, BILL-029, BR-028 |
| US-042 | As an admin/agent, I want assignment and internal notes so that the team coordinates. | Notes are never sent to the customer. Assignment is audited. | INBOX-004, INBOX-005, INBOX-009 |
| US-043 | As an agent, I want quick replies so that I answer common questions faster. | Org-scoped canned responses. | INBOX-006 |
| US-044 | As an agent, I want to search conversations so that I find history. | Search by phone, name or text, with pagination. | INBOX-007 |

### Campaigns (R1)
| ID | Story | Acceptance criteria | Reqs |
|---|---|---|---|
| US-050 | As a marketer, I want to build a campaign draft so that I can prepare a broadcast. | Approved template only. Variable mapping with fallbacks. Audience from segments, groups or tags. | CAM-001, CAM-015 |
| US-051 | As a marketer, I want eligibility and a cost estimate before sending so that there are no surprises. | (1) Breakdown of exclusions by reason. (2) Estimate shows the pricing version and "estimate" label, with GST shown separately. | CAM-002, CAM-003 |
| US-052 | As a marketer/approver, I want to schedule or launch with optional approval so that sends are controlled. | (1) The full estimate is reserved atomically, or launch is blocked with the shortfall. (2) The snapshot is frozen. (3) Editing invalidates approval. | CAM-004, CAM-005, CAM-006, CAM-011, CAM-012 |
| US-053 | As a marketer, I want to pause, resume or cancel so that I can react to problems. | (1) Cancel releases the remaining reservation. (2) The UI states that submitted messages cannot be recalled. | CAM-008, CAM-009 |
| US-054 | As a marketer, I want a campaign report so that I can measure results. | Counts per status including unknown and excluded, and cost reserved, settled and released, all from authoritative records. | CAM-010, REPORT-005 |

### Billing (R1)
| ID | Story | Acceptance criteria | Reqs |
|---|---|---|---|
| US-060 | As an owner/billing manager, I want to subscribe and pay so that my org is active. | Razorpay test mode. The subscription activates only after verified payment. | BILL-001, BILL-002, BILL-003 |
| US-061 | As a billing manager, I want to recharge credits so that campaigns can run. | (1) Minimum ₹500. (2) The amount is set by the server. (3) Credited once after verified capture. (4) Receipt. | BILL-011, BILL-012, BILL-027 |
| US-062 | As a billing manager, I want to see available and reserved balance, the ledger and payment history so that spend is transparent. | Every movement is shown with reference and balance-after. Export. | BILL-010, BILL-018, BILL-026 |
| US-063 | As an owner/billing manager, I want low-balance alerts so that sends aren't interrupted. | Configurable threshold. Deduplicated email + in-app alert. | BILL-017, NOTIF-001 |
| US-064 | As an owner, I want clear past-due handling so that I can recover service. | Grace-period banner, then suspension that blocks sending but allows billing. | BILL-002, BR-012 |
| US-065 | As an owner, I want to request a refund under the policy so that unused credit can be returned. | Only from unreserved available balance. Processed by super admin. Audited ledger entries. | BILL-019, BILL-021, BILL-028 |

### Media (R1)
| ID | Story | Acceptance criteria | Reqs |
|---|---|---|---|
| US-070 | As a marketer, I want to upload media to a library so that I can reuse it. | (1) Signed, constrained upload. (2) Validation and quarantine before use. (3) Quota enforced. | MEDIA-001…004, MEDIA-006, MEDIA-009 |
| US-071 | As a marketer, I want to use library media in templates and campaigns. | The server fetches the asset and uploads it to the provider. No confidential public URLs. | MEDIA-007, TPL-005 |
| US-072 | As an agent, I want to view customer attachments securely. | Short-lived authorized access only. Cross-tenant access denied. | MEDIA-005, MEDIA-008 |
| US-073 | As a marketer/admin, I want to delete media safely. | In-use assets are blocked. Deletion is idempotent. Retention applied. | MEDIA-010, MEDIA-011 |

### Reporting, admin and audit (R1)
| ID | Story | Acceptance criteria | Reqs |
|---|---|---|---|
| US-080 | As an owner/marketer/billing manager, I want usage and spend dashboards. | Derived from authoritative records. Org timezone and DD-MM-YYYY. | REPORT-001, REPORT-003, REPORT-004 |
| US-081 | As an owner/admin/marketer, I want to export campaign reports. | Tenant-scoped, permissioned, audited. | REPORT-002 |
| US-090 | As a super admin, I want to manage tenants so that I can operate the platform. | Separate admin area, MFA, suspend/reactivate with reason, no impersonation. | ADMIN-001…003, ADMIN-009, TEN-009, AUTH-013 |
| US-091 | As a super admin, I want versioned pricing so that charges are traceable. | Immutable once effective. Official source and retrieval date required before marking verified. | ADMIN-004, BILL-022, BILL-025 |
| US-092 | As a super admin, I want audited adjustments so that errors are corrected without silent edits. | Compensating entries only. Reason + MFA re-auth. | ADMIN-006, BILL-020 |
| US-093 | As a super admin, I want reconciliation cases so that money mismatches are caught. | Daily jobs create cases. Resolution notes are audited. | ADMIN-007, BILL-024 |
| US-094 | As a super admin, I want to manage plans and feature flags. | Flags never bypass authorization. | ADMIN-005, PLAT-002, BILL-001 |
| US-095 | As an owner/admin, I want my org's audit log. | Own org only. Append-only. Filterable. | AUDIT-001…003 |
| US-130 | As a super admin, I want configurable branding so that the product can be renamed. | Name, logo, colors and support contacts without code changes. | PLAT-001 |

### Release 2
| ID | Story | Acceptance criteria | Reqs |
|---|---|---|---|
| US-100 | As a marketer, I want a visual flow builder so that I can automate replies. | All listed node types. Validation before publish. | AUTO-001, AUTO-003 |
| US-101 | As a marketer, I want immutable flow versions so that changes are safe. | Running flows keep their version. Rollback by republishing. | AUTO-002 |
| US-102 | As an agent, I want human handover to stop automation. | Automation is suppressed while handover is active. | AUTO-008 |
| US-103 | As an admin, I want run logs so that I can debug flows. | Step outputs (redacted), budgets and termination reasons. | AUTO-004, AUTO-005, AUTO-010 |
| US-110 | As a developer, I want scoped API keys so that integrations are secure. | Shown once, hashed, rotate, revoke. | API-002 |
| US-111 | As a developer, I want to send messages via API idempotently. | 202 + message id. Idempotency-Key honored. Rate limits. | API-001, API-003…009 |
| US-112 | As a developer, I want OTP send and verify. | CSPRNG, digest storage, TTL, single use, attempt and resend limits, no enumeration. | OTP-001…004 |
| US-113 | As a developer, I want signed outbound webhooks. | HMAC + timestamp, retries, DLQ, redelivery. | HOOK-001…003 |
| US-120 | As a billing manager, I want tax invoices and credit notes. | Sequential, immutable [NEEDS LEGAL REVIEW]. | INV-001, INV-002 |
| US-121 | As a marketer, I want advanced analytics. | Funnels, comparisons, scheduled exports. | REPORT-010, REPORT-011 |
| US-122 | As an owner/admin, I want advanced inbox features. | Labels, SLA timers, bulk actions, collision detection. | INBOX-020 |

## 10. Dependencies and constraints
- Meta: Cloud API access, Embedded Signup or partner eligibility, test number (Phase 6) [VERIFY]
- Razorpay: test-mode account (free), and later KYC for live mode
- Cloudinary: free tier (D-019); malware-scan approach (U-13)
- MongoDB Atlas free tier and a cloud Redis free tier (D-012) [VERIFY limits]
- Constraints: no paid services without approval; one developer; Windows Server dev host without Docker

## 11. Assumptions and open decisions
See SRS §12 (assumptions A-xx, unresolved decisions U-xx).

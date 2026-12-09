# Spectra Connect — Software Requirements Specification (SRS)

| Field | Value |
|---|---|
| Version | 1.0 (Gate 1 approved) |
| Date | 02-12-2026 |
| Status | **Approved at Gate 1 (02-12-2026), provisional defaults per `docs/decisions/GATE1_DECISIONS.md` (D-022…D-027)** |
| Related | [PRD](PRD.md) · [Permission matrix](PERMISSION_MATRIX.md) · [Traceability](../../project-management/REQUIREMENTS_MATRIX.md) · [Decisions](../decisions/PHASE0_DECISIONS.md) |

## 1. Introduction

### 1.1 Purpose and scope
This document specifies the functional and non-functional requirements of Spectra Connect Release 1 (R1) and Release 2 (R2). It is library-agnostic: technology choices are made at Gate 2 (ADRs).

### 1.2 Conventions
- **Requirement row format** (machine-parsed by `scripts/gen_traceability.py`):
  `| ID | Release | Priority | Requirement | Acceptance criterion | Stories | Verification |`
- **Priority:** Must / Should / Could (MoSCoW). Future items are listed in PRD §5.4 and are not specified here.
- **Verification codes:** U unit · I integration · E end-to-end (Playwright) · S security/permission · C concurrency/race · R recovery/failure-injection · P performance/load · M manual/GUI · D documentation/review.
- **Markers:** [VERIFY] external provider fact to confirm from official docs (SRS §13) · [NEEDS LEGAL REVIEW] · [PROVISIONAL] business default · U-xx unresolved decision (§12.2).
- **Money:** integer paise (₹1 = 100 paise). Percentages are in basis points (1% = 100 bps). **Time:** stored in UTC, displayed in the org timezone, format DD-MM-YYYY, locale en-IN.

### 1.3 Definitions
| Term | Meaning |
|---|---|
| Organization / tenant | A customer business account; the isolation boundary for all tenant-owned data |
| WABA | WhatsApp Business Account (Meta) |
| Service window | The period after a customer's last inbound message during which free-form replies are allowed [VERIFY: currently 24 h] |
| Billable event | A provider-reported event that makes a message chargeable under the verified pricing rules [VERIFY] |
| Reservation | Funds moved from available to reserved before dispatch |
| Settlement | Conversion of reserved funds into a final debit for a verified billable event |
| Outbox | Persisted record of an intended side effect (e.g. a send), dispatched asynchronously and recoverable |
| Mock provider | Deterministic in-process/HTTP simulation of the WhatsApp provider for dev/test |

## 2. Overall description

### 2.1 System context
Actors: tenant users (browser), platform super admins (browser), developers (REST API, R2), end customers (WhatsApp, via Meta), Meta Cloud API (outbound calls + inbound webhooks), Razorpay (checkout, API, webhooks), Cloudinary (signed uploads, delivery, notifications), email provider (account notifications), MongoDB, Redis.

### 2.2 Trust boundaries (input to the Phase 2 threat model)
Browser ↔ web app · API client ↔ public API · Meta / Razorpay / Cloudinary webhooks ↔ ingress · web/worker ↔ MongoDB / Redis / Cloudinary / Meta / Razorpay · automation HTTP node ↔ arbitrary internet (R2) · platform admin ↔ tenant data.

### 2.3 Operating environment
Dev: Windows Server 2022, local Next.js and Node workers, cloud MongoDB Atlas (replica set) and cloud Redis free tiers, Cloudinary free tier, Razorpay test mode, mock WhatsApp (D-012). Production: Linux, Docker, hosting TBD (U-17).

### 2.4 Constraints
D-001…D-021 in [PHASE0_DECISIONS.md](../decisions/PHASE0_DECISIONS.md) are binding: MongoDB and Cloudinary are mandatory; no paid services, live sends or public tunnels without approval; modular monolith; no AI features.

## 3. Functional requirements

### 3.1 Authentication (AUTH)
| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| AUTH-001 | R1 | Must | Email + password registration with email verification. | Unverified users cannot create or join an org; verification token is single-use and expires (default 24 h, configurable). | US-001 | U,I,E,S |
| AUTH-002 | R1 | Must | Password policy and secure hashing. | Minimum 12 characters, maximum ≥ 64 characters, enforced server-side; stored only as an argon2id hash (bcrypt only if the Gate 2 ADR requires it, with its 72-byte input limit handled and documented); never logged. | US-001 | U,S |
| AUTH-003 | R1 | Must | Brute-force protection without account enumeration. | Login, registration and reset return identical responses for existing and non-existing accounts; per-account throttling (default: progressive delay after 5 failures in 15 min, temporary lock for 15 min after 10) and per-IP throttling (default 20 attempts/min) [PROVISIONAL]; tests prove both. | US-006 | I,S |
| AUTH-004 | R1 | Must | TOTP MFA required for `platform_super_admin`, `organization_owner`, `organization_admin`, `billing_manager` and `developer`; optional for others; an org policy can require it for all. | A privileged user without verified MFA in the current session receives 403 on every protected route and API except MFA enrollment and logout. | US-002 | I,E,S |
| AUTH-005 | R1 | Must | MFA recovery codes. | 10 codes shown once, stored hashed, each single-use; regeneration invalidates the old set; audited. | US-002 | U,S |
| AUTH-006 | R1 | Must | Password reset by email. | Token single-use, TTL ≤ 60 min, invalidates all other sessions; neutral response for unknown email. | US-006 | I,S |
| AUTH-007 | R1 | Must | Revocable server-side sessions. | Users can list and revoke sessions; sessions are revoked on password change, membership removal, privilege reduction, user suspension and org suspension (for affected scopes) within 60 s. | US-005, US-006 | I,S |
| AUTH-008 | R1 | Must | Cookie and CSRF protection. | Session cookies HttpOnly, Secure (non-dev), SameSite=Lax or stricter; state-changing cookie-authenticated requests require CSRF protection or same-origin checks; tests demonstrate rejection. | — | S |
| AUTH-009 | R1 | Must | Session timeouts. | Configurable idle and absolute timeouts; proposed defaults: super admin 30 min idle / 12 h absolute; tenant users 12 h idle / 7 d absolute [PROVISIONAL]. | — | I,S |
| AUTH-010 | R1 | Must | Re-authentication for sensitive actions. | Ownership transfer, org deletion, granting owner/admin/billing_manager/developer roles, MFA reset, email change, wallet adjustment, refund, pricing activation, API key creation, webhook secret rotation, tenant data export, break-glass access and number disconnect require password + MFA within the last 5 min. | US-005, US-092 | I,S |
| AUTH-011 | R1 | Must | Secure email change. | Requires re-auth; verification link to the new address; notification to the old address with a revert link valid 72 h; all other sessions revoked on completion; audited. | US-006 | I,S |
| AUTH-012 | R1 | Must | Lost-MFA recovery. | Recovery codes first; otherwise an org owner resets MFA for other members; an owner's MFA is reset only by a super admin following a documented identity-verification procedure, with re-auth, reason, audit, email notification and a 24 h delay before the reset takes effect. CR-007 (D-059): at least two identity checks, one strong (email or phone alone never suffices); mandatory ticket; approval by a second platform admin; the owner can cancel during the delay; the reset removes the secret and backup codes, revokes all sessions and reset links and forces re-enrolment before any access; per-admin and per-person rate limits with audited limit hits; admins never see passwords, secrets or codes; emergency procedure documented separately (`docs/runbooks/MFA_RECOVERY.md`). CR-008 (D-064, D-065): limits configurable with bounded secure defaults (3 requests per admin per day, 5 unmatched lookups, 3 per person in 30 days); a request above a limit needs a one-time escalation approved by a second admin; identity evidence is kept outside the platform (never in Cloudinary), at most 30 days after closure, and its deletion is confirmed and audited. | US-002 | I,S,E |
| AUTH-013 | R1 | Must | Super admin provisioning. | No self-signup path to `platform_super_admin`; accounts are created only by an operator command run with server access; MFA enrollment forced at first login; creation and removal audited. | US-090 | S,D |
| AUTH-014 | R1 | Should | User account deletion. | A user can delete their own account unless they are the sole owner of any org (must transfer or delete first); PII removed; audit entries keep a pseudonymous actor ID. | US-006 | I,S |

### 3.2 Tenancy and organization management (TEN)
| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| TEN-001 | R1 | Must | Create organization during onboarding. | Required: display name, country (default IN), timezone (default Asia/Kolkata), contact email; creator becomes `organization_owner`; audited. | US-001 | I,E |
| TEN-002 | R1 | Must | Server-side tenant context. | A user may belong to several orgs; the active org is chosen explicitly and resolved from the server-side session + active membership on every request; any client-supplied organizationId is ignored or must match, otherwise 404. | US-001 | I,S |
| TEN-003 | R1 | Must | Invitations. | Invite by email + role; token single-use, bound to email, expires (default 7 d), revocable; resend rate-limited; audited. | US-003, US-004 | I,E,S |
| TEN-004 | R1 | Must | Role assignment constraints. | Grantable roles: owner → any role (a second owner requires re-auth; transfer per TEN-006); admin → marketer and support_agent only, and admins may suspend or remove only marketer and support_agent members (billing_manager carries billing powers admins lack, and developer is an MFA-required integration role the owner controls, so only owners grant, suspend or remove admin, billing_manager and developer members); nobody can change their own role; the last owner cannot be removed or demoted. | US-003, US-005 | U,I,S |
| TEN-005 | R1 | Must | Membership lifecycle invited → active ⇄ suspended → removed. | Suspension and removal revoke sessions; removed users' authored data remains org-owned; invalid transitions are rejected. | US-005 | U,I |
| TEN-006 | R1 | Must | Ownership transfer. | Requires current owner re-auth (AUTH-010); target must be an active member with MFA; audited; old owner becomes admin. | US-005 | I,S |
| TEN-007 | R1 | Must | Tenant isolation everywhere. | Every tenant-owned document carries organizationId; every repository query, job payload, socket room, media asset, export, webhook route and cache key is tenant-scoped and verified; automated cross-tenant suite (SEC-010) passes for every resource. | all | S,I |
| TEN-008 | R1 | Must | Organization settings. | Edit display name, timezone, default country code, logo (MEDIA), business hours (Should); the low-balance threshold is a billing setting (BILL-017, owner/billing_manager only); changes audited. | US-007 | I,E |
| TEN-009 | R1 | Must | Organization suspension (platform). | A suspended org cannot send, launch, schedule or call the API; users get read-only access plus billing pages; scheduled campaigns pause; audited with reason. | US-090 | I,S |
| TEN-010 | R1 | Should | Organization deletion. | Owner requests with re-auth; pending_deletion for 30 days (cancellable) [PROVISIONAL]; then purge per retention (§11) except records legally required (ledger, invoices, audit) [NEEDS LEGAL REVIEW]. | US-007 | I,R |
| TEN-011 | R1 | Should | Onboarding checklist. | Shows completion of: email verified, MFA, org, subscription, WhatsApp connected, contacts, template approved, first campaign. | US-001 | E |
| TEN-012 | R1 | Must | Plan quotas enforced per org. | Users, contacts, numbers and storage limits from the active plan are enforced server-side with clear errors. | US-020, US-070 | U,I |

### 3.3 WhatsApp integration (WA)
| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| WA-001 | R1 | Must | Provider-independent adapter interface. | Covers send (text, template, media, interactive), media upload/fetch, template CRUD/sync, phone/WABA info, webhook verification and parsing to normalized events; adapters: `mock` and `meta-cloud`; selected per environment and per account; app code never calls provider SDKs or HTTP directly. CR-008 (D-069, 6b): the official Meta Cloud API adapter implements text, template, media and interactive (reply buttons, list) sends, media upload/download, template submit/list/delete and number health over a configurable Graph API version, with documented-limit validation; outside production it may message only allow-listed recipients; mock-verified only until 6g. | US-010 | U,I,D |
| WA-002 | R1 | Must | Deterministic mock provider. | Simulates accept, sent, delivered, read, failed (normalized error codes), timeouts/ambiguous outcomes, duplicate and out-of-order status events, inbound text and media, template approve/reject, rate-limit errors and billable flags; seeded scenarios are reproducible in CI. | US-010 | U,I |
| WA-003 | R1 | Must | Official onboarding. | Supports Meta Embedded Signup (or an approved partner onboarding flow) to obtain WABA ID, phone number ID and business token [VERIFY eligibility]; manual credential entry is allowed only in non-production for Meta test assets; production use blocked until PG-1. | US-010 | I,M |
| WA-004 | R1 | Must | Global uniqueness of number and WABA ownership. | A provider phone-number ID or WABA ID can be actively mapped to only one org (unique index); a concurrent double-connect results in exactly one success. | US-010 | I,C,S |
| WA-005 | R1 | Must | Credential protection. | Access tokens and secrets are encrypted at rest with app-level encryption (key from the secret store, rotatable); never returned to clients or logged; decrypted only in server/worker memory. CR-008 (6b): the decrypted token is passed to the adapter in memory only, sent only in the Authorization header to Meta hosts (Graph and the media download host), never in URLs, logs or errors; accounts connected with another provider are refused. | US-010 | U,S |
| WA-006 | R1 | Must | Webhook ingress verification. | GET verification challenge validated against the configured verify token; POST signature (`X-Hub-Signature-256`, HMAC-SHA256 of the raw body with the app secret; verified 02-12-2026, PROVIDER_FACTS M12) validated before parsing; failure → 401 with no processing; body size limit ≥ the provider maximum (Meta 3 MB) and configurable. | US-040 | I,S |
| WA-007 | R1 | Must | Persist-then-acknowledge ingestion. | Validated events are persisted (webhook_events) with a source-specific dedup key (Meta inbound: provider message ID; Meta status: provider message ID + status + provider timestamp; Razorpay: event ID; Cloudinary: notification signature + timestamp) [VERIFY per source], acknowledged within the NFR-004 target, then processed asynchronously; replays of the same event cause no duplicate effects. | US-040 | I,C,R |
| WA-008 | R1 | Must | Tenant resolution from verified mapping. | The tenant is derived only from the payload's phone-number/WABA identifiers matched to stored mappings; unmapped or mismatched events are quarantined and alerted, never assigned to a tenant. | US-040 | I,S |
| WA-009 | R1 | Must | Number health and limits. | Quality rating, number status (must be CONNECTED to send), portfolio messaging limit (`whatsapp_business_manager_messaging_limit`; the deprecated per-number tier is not used), name status and restriction flags are synced (webhook + periodic) [VERIFY full enums, PROVIDER_FACTS M11]; displayed; restricted states block or limit sending per BR-011. | US-011 | I,M |
| WA-010 | R1 | Must | Disconnect and reconnect. | Disconnect (re-auth) stops sends, pauses running and scheduled campaigns using the number, deregisters webhooks where applicable and retains history; reconnect re-runs WA-003/WA-004. | US-012 | I,E |
| WA-011 | R1 | Must | Provider-aware rate limiting. | Per-number throughput (default 80 messages/s, configurable per number) and **per-business-portfolio** messaging limits shared by all numbers of the portfolio (unique users outside the service window per rolling 24 h; tier read from the provider) enforced before dispatch with configurable values (verified 02-12-2026, PROVIDER_FACTS M9/M10); throughput errors (Meta 130429) trigger backoff, not failure. | US-011 | U,I,C,P |
| WA-012 | R1 | Must | Normalized error taxonomy. | Provider errors map to retryable / non-retryable / ambiguous / policy classes; retryable uses bounded exponential backoff with jitter; ambiguous goes to reconciliation (MSG-005); mapping table is unit-tested. CR-008 (6b): on sends, only definite throttling refusals are retried in the adapter; HTTP 5xx, timeouts, dropped connections, unreadable replies and "unknown/temporarily unavailable" codes are ambiguous and never re-sent; repeated or concurrent sends with the same callback data share one request. | — | U,I |
| WA-013 | R1 | Should | Multi-number data model. | Data model supports multiple numbers per org; UI limited to one in R1 behind a feature flag (A-04). | — | D,U |
| WA-014 | R1 | Could | Solution Partner adapter extension point. | Documented adapter contract allows adding an authorized partner adapter without changing domain modules. | — | D |

### 3.4 Messaging core (MSG)
| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| MSG-001 | R1 | Must | Service-window enforcement. | Free-form (non-template) messages allowed only while the service window is open, computed from the latest authoritative inbound message or call timestamp (24 h, reset by each new user message or call; verified 02-12-2026, PROVIDER_FACTS M1; window length stored as configuration); otherwise only approved templates are allowed; server-side check. | US-041 | U,I |
| MSG-002 | R1 | Must | Message status state machine. | States: queued, submitted, sent, delivered, read, failed, unknown, failed_unreconciled; forward-only by rank (read > delivered > sent > submitted); late lower-rank events are recorded in history without regressing; failed after sent is recorded as a correction with reason; a settlement already made is reversed (compensating entry) only when the provider confirms non-billability [VERIFY] (BR-025); full status history kept; transitions per SM-002. | US-054 | U,C |
| MSG-003 | R1 | Must | Out-of-order status correlation. | Status events arriving before the submission ack are parked and re-correlated (retry window, default 15 min), then flagged if still unmatched. | — | I,C |
| MSG-004 | R1 | Must | Transactional outbox. | The intent to send is persisted in the same transaction as the business change (and reservation); a dispatcher enqueues pending outbox records; undispatched records are recovered after a crash with no loss. | — | I,R |
| MSG-005 | R1 | Must | Ambiguous submissions are not blindly retried. | A timeout or connection loss after the request is sent marks the message unknown; it resolves via later status webhook or provider lookup where available [VERIFY]; never resent automatically; reservation handled per BILL-016. | — | I,R |
| MSG-006 | R1 | Must | Inbound message processing. | Text, media (via MEDIA-008), interactive/button replies, reactions and location are stored; unsupported types stored as an `unsupported` placeholder; conversation updated; opt-out keywords evaluated (CRM-009). | US-040 | I |
| MSG-007 | R1 | Must | Send idempotency. | Every outbound send has an idempotency key (recipient-snapshot ID, conversation request ID or API key); retries and double-clicks produce at most one provider submission. | US-041 | U,C |
| MSG-008 | R1 | Must | Pre-send guard chain. | Immediately before each provider submission: org active, subscription allows sending, number connected and not restricted, contact not deleted, consent and suppression (CRM-011), window/template rules, template approved, reservation present, rate limits; send eligibility follows the BR-028 decision table; each failure yields a recorded exclusion reason. | US-041, US-052 | U,I,C |
| MSG-009 | R1 | Must | 1:1 business-initiated send. | Permitted roles can send an approved template to a single contact from the contact profile even without an existing conversation; passes MSG-008 and BILL-029; creates or opens the conversation. | US-041 | I,E |

### 3.5 Contacts, consent and segmentation (CRM)
| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| CRM-001 | R1 | Must | Contact CRUD. | Phone required and normalized to E.164 using the org default country; invalid numbers rejected with reason; optional name, email, language, custom fields, tags. | US-020 | U,I,E |
| CRM-002 | R1 | Must | Per-tenant deduplication. | Unique (organizationId, phoneE164); a duplicate create returns 409 referencing the existing contact; concurrent creates yield exactly one record. | US-020 | I,C |
| CRM-003 | R1 | Must | CSV import with preview. | CSV ≤ 10 MB and ≤ the remaining contact quota [PROVISIONAL]; UTF-8 with BOM tolerance; column mapping; preview counts of valid, invalid, in-file duplicate and existing; duplicate policy skip/update; async job with progress, summary and downloadable row-error report (kept 7 days); the source file is not retained after the job. | US-021 | U,I,E |
| CRM-004 | R1 | Must | CSV formula-injection protection. | Exported cells starting with = + - @ tab or CR are neutralized; tested. | US-025 | U,S |
| CRM-005 | R1 | Must | Consent declaration on import. | Importer must declare consent source, scope(s) and date, or map a consent column; rows without valid consent are imported with consent `unknown` and are ineligible for business-initiated messages. | US-021, US-023 | U,I |
| CRM-006 | R1 | Must | Tags, groups and basic segments. | Static groups; tags; segments as AND-combined filters on tags, custom fields, consent status, created date and last inbound date; preview count; segments evaluated at campaign launch. | US-022 | U,I |
| CRM-007 | R1 | Should | Custom field definitions. | Types text, number, date, boolean, select; up to 25 per org [PROVISIONAL]; validated on write and import. | US-022 | U,I |
| CRM-008 | R1 | Must | Consent records. | Append-only per contact and scope (`marketing`, `utility`, `authentication`) with status, source (import, manual, inbound, form, API), timestamp, actor and evidence note; current status derived from the latest record. | US-023 | U,I |
| CRM-009 | R1 | Must | Opt-out handling. | Configurable keyword list (default STOP, UNSUBSCRIBE; case-insensitive whole-message match) and manual opt-out by permitted roles set the marketing, utility and authentication scopes to opted-out immediately (effect per BR-007 / §4.1); a provider marketing-preference stop (Meta `user_preferences` = stop, PROVIDER_FACTS M7) sets the marketing scope to opted-out, and a provider `resume` is recorded as evidence but does not re-opt-in by itself (approved at Gate 2, D-033); optional confirmation reply if permitted [VERIFY]; re-opt-in requires a new consent record (inbound START keyword or documented evidence). | US-024 | U,I,E |
| CRM-010 | R1 | Must | Org suppression list. | Suppressed numbers persist as a keyed hash (HMAC) of the E.164 number, even after contact deletion, and block all business-initiated messages except legally/operationally required ones per BR-007. | US-024, US-026 | U,I |
| CRM-011 | R1 | Must | Permission recheck at send time. | Consent and suppression are read at the moment of dispatch (not only at launch); an opt-out arriving mid-campaign prevents all not-yet-submitted messages to that contact. | US-024 | I,C |
| CRM-012 | R1 | Must | Contact export. | Permissioned (PERMISSION_MATRIX), tenant-scoped, async for large sets, audited, CSV-injection safe, link expires in 15 min. | US-025 | I,S |
| CRM-013 | R1 | Must | Contact erasure. | Erasure immediately removes the contact's PII and custom fields from the contact record and hides the contact everywhere in the UI; propagation to message bodies, media and all other stores listed in PRIV-006 completes within 24 h [PROVISIONAL] and is tracked per store (CR-004); the hashed suppression entry and minimal consent evidence are retained as permitted [NEEDS LEGAL REVIEW]; audited. | US-026 | I,S |
| CRM-014 | R1 | Must | Contact quota. | Default 10,000 per org (plan-configurable); enforced on create and import with a clear error. | US-020 | U,I |
| CRM-015 | R1 | Must | Contact search. | Search by phone prefix, name and tag; cursor pagination; p95 within NFR-002 at 10,000 contacts per org. | US-020 | I,P |
| CRM-016 | R1 | Must | Business-scoped user IDs (BSUID). | A contact is identified by its E.164 phone, its provider BSUID, or both (verified 02-12-2026: webhooks always carry `user_id`, `wa_id` may be omitted; PROVIDER_FACTS M20); unique per org on each identifier present (BSUIDs scoped per provider portfolio); inbound events match on BSUID first, then phone, and merge when both later appear (audited); sends use the phone when known, else the BSUID; authentication templates are never sent to a BSUID-only contact (excluded with reason); consent and suppression apply to both identifiers. | US-020, US-040 | U,I,C |

### 3.6 Templates (TPL)
| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| TPL-001 | R1 | Must | Template authoring. | Name, category (marketing, utility, authentication), language, header (none, text, image, video, document), body with positional variables, footer, buttons (quick reply, URL, phone); component types and validation limits are stored as configuration with source and date, not hardcoded [VERIFY component types and limits]. | US-030 | U,I,E |
| TPL-002 | R1 | Must | Preview. | Renders a WhatsApp-style preview with sample variables; accessible text alternative. | US-030 | E,M |
| TPL-003 | R1 | Must | Submission and status sync. | Submit via adapter; statuses draft, pending, approved, rejected (reason), paused, disabled [VERIFY] updated by webhook and periodic sync; the provider-assigned category is stored. | US-031 | I |
| TPL-004 | R1 | Must | Only approved templates for business-initiated sends. | Template status rechecked at dispatch; non-approved → message excluded with reason; campaign auto-pauses if its template becomes paused or disabled. | US-031 | U,I,C |
| TPL-005 | R1 | Must | Media headers via Cloudinary. | Header media chosen from the library; server uploads to provider as required [VERIFY mechanism]; no confidential public URL is exposed. | US-030, US-071 | I,S |
| TPL-006 | R1 | Should | Import existing templates. | Templates already in the WABA are synced into the library as read-only until edited. | US-031 | I |
| TPL-007 | R1 | Must | Edit and delete rules. | Edits follow provider rules [VERIFY]; deletion blocked while referenced by scheduled or running campaigns. | US-031 | U,I |
| TPL-008 | R1 | Must | Provider category changes. | A provider category change (Meta `template_category_update` webhook or sync; verified 02-12-2026, PROVIDER_FACTS M3) updates the template's provider category, notifies template owners, and auto-pauses scheduled and running campaigns using it; resume re-runs eligibility (consent for the new category, §4.1) and re-prices: unsent lines are re-priced at the new category price and the difference is reserved or released atomically (eager per-batch re-pricing while the campaign is held, `docs/architecture/BILLING_DESIGN.md` §4.3; insufficient funds → campaign stays paused with the shortfall shown); messages already submitted are settled per BR-025. | US-031, US-053 | U,I,C |

### 3.7 Campaigns (CAM)
| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| CAM-001 | R1 | Must | Campaign draft. | Name, number, approved template, audience (segments, groups, tags, selected contacts), media, schedule (now or a later time in org timezone); drafts autosave. | US-050 | I,E |
| CAM-002 | R1 | Must | Eligibility breakdown. | Shows total, eligible and excluded counts by reason (no consent for category, opted-out, suppressed, invalid, duplicate, missing variable, deleted, limits). | US-051 | U,I,E |
| CAM-003 | R1 | Must | Cost estimate. | Eligible × applicable price (category × recipient market, active verified pricing version, markup) in paise; labelled "estimate"; shows pricing version, GST separately as configured [NEEDS LEGAL REVIEW], current available balance and shortfall. | US-051 | U,I |
| CAM-004 | R1 | Should | Optional approval workflow. | Org setting; marketer submits → owner/admin approves or rejects with comment; any edit after approval returns to draft; audited. | US-052 | U,I,E |
| CAM-005 | R1 | Must | Launch and recipient snapshot. | At launch (or scheduled start) the audience is evaluated once into an immutable campaign_recipients snapshot (deduplicated); later contact additions are not included; per-message checks still run (MSG-008). | US-052 | I,C |
| CAM-006 | R1 | Must | Funds reservation at launch. | Launch atomically reserves the full estimate (BILL-013); insufficient available → launch rejected with shortfall (no partial launch); for scheduled campaigns, reservation is attempted at start, and failure → status failed_insufficient_funds + notification. | US-052 | I,C |
| CAM-007 | R1 | Must | Fair, rate-limited dispatch. | Batched queue processing honoring WA-011 per-number limits, NFR-015 tenant fairness and backpressure; progress counters update at least every 5 s while running. | US-052 | I,C,P |
| CAM-008 | R1 | Must | Pause, resume, cancel. | Pause stops new submissions within 10 s; resume re-runs guards; cancel stops remaining and releases the unused reservation; UI states that submitted messages cannot be recalled. | US-053 | I,E,C |
| CAM-009 | R1 | Must | Campaign state machine. | States and transitions exactly as SM-001 (incl. failed_insufficient_funds, failed_missed, financially_closed); invalid transitions rejected (unit-tested transition table). | US-053 | U |
| CAM-010 | R1 | Must | Campaign report. | Counts per message state incl. unknown and excluded-by-reason; reserved, settled and released amounts; derived from message and ledger records only. | US-054 | I,E |
| CAM-011 | R1 | Must | Scheduling correctness. | Scheduled time entered in org timezone, stored UTC, minimum lead time 5 min, edit/cancel before start; scheduler survives restart. | US-052 | U,I,R |
| CAM-012 | R1 | Must | No duplicate recipients. | A contact appears at most once per campaign snapshot; recipient processing is idempotent. | US-052 | U,C |
| CAM-013 | R1 | Should | Test send. | Send the campaign message to up to 5 org members' verified numbers (mock in dev); billed normally. | US-050 | I |
| CAM-014 | R1 | Must | Crash-safe execution. | Worker crash mid-campaign → resumes from persisted recipient states; no recipient submitted twice; no recipient skipped. | US-052 | R,C |
| CAM-015 | R1 | Must | Variable mapping. | Each template variable maps to a contact field, custom field or static value with optional fallback; recipients with missing values and no fallback are excluded with reason. | US-050 | U,I |
| CAM-016 | R1 | Should | Auto-pause on quality signals. | A campaign auto-pauses when provider quality drops or the failure rate exceeds a configurable threshold (default 20% over 200 attempts) [PROVISIONAL]; owner notified. | US-053 | I |
| CAM-017 | R1 | Must | Bounded pause. | A campaign paused for more than 14 days (configurable) [PROVISIONAL] is auto-cancelled: unsent reservation lines released per BILL-015; owner notified 48 h before. | US-053 | I |

### 3.8 Shared inbox (INBOX)
| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| INBOX-001 | R1 | Must | Conversation list. | Shows contact, last message, unread count, assignee, status (open, pending, resolved), window-remaining indicator; filter by status and assignee; cursor pagination. | US-040 | I,E |
| INBOX-002 | R1 | Must | Authorized real-time updates. | Socket rooms or streams are joined only after server-side verification of membership and inbox permission; events contain only that org's data; revoked sessions are disconnected. | US-040 | I,S |
| INBOX-003 | R1 | Must | Reply composer. | Text, media (library or upload), template picker when outside window; shows window status and estimated cost for billable messages; disabled state explains the reason. | US-041 | E,M |
| INBOX-004 | R1 | Must | Assignment. | Self-assign; owner/admin assign to any agent; unassigned queue; audited. | US-042 | I,E |
| INBOX-005 | R1 | Must | Internal notes. | Visually distinct, never sent to the customer, org-member visible only. | US-042 | I,S |
| INBOX-006 | R1 | Should | Quick replies. | Org-scoped canned responses with shortcut search. | US-043 | I |
| INBOX-007 | R1 | Should | Conversation search. | By phone, name and message text (indexed), paginated, tenant-scoped. | US-044 | I,P |
| INBOX-008 | R1 | Must | Opt-out awareness. | Composer shows consent/opt-out status; business-initiated marketing blocked for opted-out contacts; replies to customer-initiated conversations follow BR-007 [VERIFY]. | US-041 | U,I |
| INBOX-009 | R1 | Must | Resolve, reopen and unread state. | Per-user unread counts; resolve/reopen; a new inbound reopens a resolved conversation. | US-042 | I |
| INBOX-010 | R1 | Should | Collision awareness. | Shows when another agent is viewing the conversation or replied within the last 2 minutes; idempotent send prevents double-submission. | US-041 | I,C |
| INBOX-020 | R2 | Should | Advanced inbox. | Labels, SLA timers, bulk actions, business-hours auto-status. | US-122 | I,E |

### 3.9 Billing: subscription, wallet, payments, pricing (BILL)
| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| BILL-001 | R1 | Must | Plan catalog. | Super admin manages plans (code, price in paise, period, quotas, feature flags) as versioned records; R1 ships one plan at ₹1,999/month (GST-exclusive [PROVISIONAL]). | US-060, US-094 | U,I |
| BILL-002 | R1 | Must | Subscription lifecycle. | pending_payment → active → past_due (grace 7 days [PROVISIONAL, U-05]) → suspended → cancelled; payment reactivates; effects per BR-011/BR-012; transitions audited. | US-060, US-064 | U,I |
| BILL-003 | R1 | Must | Subscription payment (test mode). | Payment via Razorpay test mode (orders or Subscriptions API, decided at Gate 2, U-08); activation only after verified capture (BILL-011 rules). | US-060 | I,E |
| BILL-004 | R1 | Must | Subscription separate from credits. | Subscription fees are never deducted from wallet credits [PROVISIONAL]. | US-060 | U |
| BILL-010 | R1 | Must | Wallet and ledger. | One INR wallet per org with buckets available, reserved, holds (refund_pending, dispute) and outstanding, all in paise; append-only ledger entries (type, signed per-bucket deltas per §5, total effect, balances after, reference, idempotency key, actor, timestamp); materialized balances updated in the same transaction as the entry. | US-062 | U,I,C |
| BILL-011 | R1 | Must | Recharge with verified payment. | Credit amount ≥ minimum (₹500 [PROVISIONAL]) and ≤ maximum (configurable); the server creates the order storing credit_amount and tax_amount (GST per BR-023) and fixes the total. Credit is triggered by the **first** of: (a) a signature-verified payment-captured / order-paid webhook, or (b) a server-side API fetch showing status `captured`; the checkout callback signature is only a client hint that triggers (b) and is neither required nor sufficient. Amount (= credit_amount + tax_amount), currency, order and org must match. A sweeper re-checks orders left in attempted/authorized state for > 15 min. Nothing is credited before `captured`; authorized-not-captured payments are captured server-side or left to provider auto-refund [VERIFY Razorpay behaviour]. | US-061 | I,S,E |
| BILL-012 | R1 | Must | Idempotent payment processing. | Unique constraints on provider payment ID, webhook event ID **and order ID for RECHARGE_CREDIT** (at most one credit per order); any additional captured payment on an already-credited order opens a reconciliation case and is refunded via the audited workflow [VERIFY multi-payment-per-order behaviour]; duplicate, concurrent or out-of-order events credit at most once (tested with parallel delivery). | US-061 | I,C |
| BILL-013 | R1 | Must | Atomic reservation. | Conditional atomic update (available ≥ amount) moves funds to reserved and creates the reservation record in one transaction; campaign reservations are tracked as per-message reservation lines under a campaign reservation (SM-003); concurrent reservations can never make available negative. | US-052 | U,C |
| BILL-014 | R1 | Must | Exactly-once settlement per billable message. | A verified billable event settles the message's snapshot price from its reservation once (unique settlement key per message); non-billable outcomes settle zero. For Meta, billability is taken from the `pricing.billable` and `pricing.category` of **`delivered` or `read`** status events only (charged on delivery under per-message pricing; `pricing` on `sent` events is ignored for billing; verified 02-12-2026, PROVIDER_FACTS M17/M18); lines are released only on terminal non-billable outcomes or deadlines (BILL-016); the adapter normalizes this into a provider-independent billable event. | US-054 | U,I,C |
| BILL-015 | R1 | Must | Release of unused reservations (per line). | Completion or cancel releases only the lines for recipients that were excluded, never submitted, failed non-billably or already settled (remainder). Lines for submitted, sent or unknown messages stay held until a billable event, a terminal non-billable status or expiry of the BILL-016 window. The campaign becomes `financially_closed` when all lines are closed. Each release is a ledger entry keyed per line. | US-053 | U,I,C |
| BILL-016 | R1 | Must | Unknown outcomes and late events. | Lines for messages submitted or sent but not yet delivered or failed are held until a delivery-wait deadline (default 30 days [PROVISIONAL, VERIFY provider delivery retry period]) and then released with a reconciliation record. Reservations for unknown outcomes are held for a reconciliation window (default 72 h [PROVISIONAL]); CR-009 (D-070): when the window ends the funds **stay held** and the line is escalated to a platform-admin reconciliation case; only an admin decision (release, or charge on provider evidence; re-authentication, reason, audit) or a provider status closes it, never the timeout alone; a later billable event is charged once as a late settlement (same per-message settlement key, the message's snapshot price) from available if sufficient, otherwise the shortfall is added to the wallet's `outstanding` balance (BR-029), which blocks new sends until cleared; available never goes negative. | US-093 | I,C,R |
| BILL-017 | R1 | Must | Low-balance alerts. | Threshold per org (default ₹200 [PROVISIONAL]); email + in-app; at most one alert per threshold crossing. | US-063 | I |
| BILL-018 | R1 | Must | Ledger visibility. | Billing roles view and export the ledger with filters; tenant-scoped; amounts formatted ₹x,xx,xxx.xx. | US-062 | I,E |
| BILL-019 | R1 | Must | Refund workflow. | Tenant request → super admin decision per policy (U-04). Refunds are not allowed while outstanding > 0. The wallet amount R is the credit portion; the provider refund is R plus its proportional tax (tax_amount × R ÷ credit_amount, rounded down to the paise) [NEEDS LEGAL REVIEW]; cumulative wallet refunds ≤ the payment's credit_amount and cumulative provider refunds ≤ the captured amount. On approval R is atomically moved from available into a `refund_pending` hold (cannot exceed unreserved available). Refund is created via Razorpay (test) against the original payment; REFUND_DEBIT is posted on the verified refund-processed event, and a refund-failed event releases the hold. Refund ID is unique; cumulative refunds ≤ captured amount of that payment; partial refunds supported. A provider refund event without a platform case (e.g. initiated in the Razorpay dashboard) of amount x posts a debit (or outstanding) of its credit portion ceil(x × credit_amount ÷ total) [NEEDS LEGAL REVIEW] and opens a reconciliation case. Audited. | US-065 | I,S,C |
| BILL-020 | R1 | Must | Audited adjustments. | Only super admin with reason, ticket reference and re-auth (AUTH-010); implemented as compensating ledger entries; no update or delete of existing entries possible through any code path; dual approval above a threshold (U-06). CR-007 (D-058): pending requests expire undecided after a configurable period (default 7 days, UTC) through an idempotent job; expired requests cannot be approved; records and audit are kept; the requester is notified. | US-092 | I,S |
| BILL-021 | R1 | Must | Disputes and chargebacks. | For a recharge payment: dispute.created → hold the disputed amount's credit portion (disputed × credit_amount ÷ total, rounded up to the paise), from available up to its balance; lost → CHARGEBACK_DEBIT of that credit portion (shortfall → outstanding, sending blocked pending review); won → hold released (or CHARGEBACK_REVERSAL if already debited), and every release first settles outstanding (BR-029). A dispute on a subscription payment never touches the wallet (BILL-004); it moves the subscription to past_due; each step idempotent per dispute ID [VERIFY Razorpay dispute events]; audited. | US-093 | I,C |
| BILL-022 | R1 | Must | Versioned pricing rules. | Each version: provider cost per category × market in a high-precision integer unit (1/10,000 paise) plus source currency, FX rate, FX source and date when the source is not INR [VERIFY provider rate currency]; markup type (fixed paise or bps) and value; scope (global, plan, org override); effective_from; source URL; retrieval date; verified_by. Immutable once effective. Exactly one effective version per scope at any time; precedence org > plan > global; effective_from takes effect only for versions in `verified` status (activation = verification + effective date). A tenant price below provider cost requires an explicit flag and audit reason. Messages store the version and price used. | US-091 | U,I |
| BILL-023 | R1 | Must | Deterministic rounding. | Percentage markup computed in integer arithmetic (bps) and rounded up to the next paise **once**, on the final tenant price per message [PROVISIONAL, U-07]; property-based tests confirm no floating-point use. | US-091 | U |
| BILL-024 | R1 | Must | Reconciliation jobs. | Daily (and on demand): (a) captured payments vs ledger credits; (b) billable events vs settlements; (c) Σ ledger vs available + reserved + refund_pending/dispute holds − outstanding; (d) provider cost reports vs settlements when available; mismatches open reconciliation cases. | US-093 | I,R |
| BILL-025 | R1 | Must | Pricing production gate. | Production billing refuses to activate any pricing version lacking verified status and official source (PG-3). | US-091 | U,I |
| BILL-026 | R1 | Must | Payment history and receipts. | Orders, payments, statuses, amounts; non-tax payment receipts in R1; tax invoices per INV-001 before real payments. | US-062 | I,E |
| BILL-027 | R1 | Must | No card data. | Payment entry only through Razorpay Checkout; the platform never receives or stores card/UPI credentials. | US-061 | S,D |
| BILL-028 | R1 | Must | Wallet on cancellation or deletion. | On subscription cancellation or org deletion: new reservations blocked; open reservation lines close via BILL-015/016; the remaining balance is refunded or forfeited per policy U-04 [NEEDS LEGAL REVIEW]; deletion blocked while outstanding > 0 or a dispute is open. | US-065, US-007 | I |
| BILL-029 | R1 | Must | Per-message reservation for single sends. | Every non-campaign send (inbox template/media, MSG-009, test send, R2 API/OTP/automation) creates its own reservation with BILL-013 semantics in the same transaction as its outbox record; free-form messages inside the window reserve the `service` category price, because service messages are billable beyond the provider's free allowance (Meta: 1,000 per number per month from 01-10-2026, PROVIDER_FACTS M17) and settle only if the provider reports them billable; a send whose resolved price is zero records an explicit zero reservation; guard exclusion releases it immediately. | US-041 | U,I,C |
| BILL-030 | R1 | Must | Price change notice. | CR-008 (D-066): a pricing version that replaces live pricing needs a customer-facing reason and takes effect at least the notice period after verification (default 7 days, configurable); affected organizations (org > plan > global) are told in-app, by email and on the dashboard with current and revised prices per category and market, the effective time and the reason; earlier versions are kept and nothing is billed retroactively; scheduled campaigns store the authorized cost and pause for approval when the cost at start is higher; an urgent provider-imposed exception needs a reason and a second administrator (`docs/runbooks/PRICE_CHANGES.md`). [NEEDS LEGAL REVIEW: contract terms] | US-091 | I,S |
| BILL-031 | R1 | Must | Refund amount discrepancies. | CR-010 (D-078): when the provider's refund amount differs from the recorded one, the refund is flagged, its hold stays and no automatic path debits or releases it; the console shows expected amount, provider amount and difference. Resolution needs a support ticket reference, a reason and a second administrator (neither may be the same person; both re-authenticate); amounts are computed from the provider record read at request and approval, never typed; only new ledger entries are added; the organization is notified; each step is audited and applies once. | US-065, US-093 | I,C,S |
| BILL-032 | R1 | Must | Unfinished refunds. | CR-010 (D-078): an approved refund without a provider ID is looked up by its receipt and adopted, and is not created again while that lookup is ambiguous or fails; unresolved refunds escalate by age (defaults 24 h warning, 72 h billing administrator, 7 days high priority, configurable; internal thresholds, not provider settlement promises); releasing a refund that never reached the provider needs proof of absence and a second administrator; a reconciliation history is kept and cannot be edited. | US-065, US-093 | I,C |
| BILL-033 | R1 | Must | Late payments on old orders. | CR-010 (D-078): an unpaid order is never dropped from provider checks only because of its age; checks become less frequent (5 min, hourly, daily, weekly, monthly); each run is bounded; an unreadable record or a failing order does not stop others and opens a case; a late capture is credited once. | US-061, US-093 | I |
| BILL-034 | R1 | Must | Two-person manual charge. | CR-010 (D-078): charging an escalated uncertain send needs a support ticket reference, a justification, recorded provider evidence that the message was delivered, read or billed, and approval by a second administrator; a missing status is not evidence; the line can settle only once. | US-092, US-052 | I,C,S |
| BILL-035 | R1 | Must | Held-funds visibility and notices. | CR-010 (D-078): the wallet shows available, reserved, total and funds held for reconciliation with the related campaign or transaction and its status; the organization is told in-app, on the dashboard and by email when funds are held longer than the configured period (default 24 h), when an investigation starts, and when held funds are charged, released or a discrepancy is resolved; ordinary short reservations raise no notice; no provider credentials, raw responses or other tenants' data are shown. | US-062 | I,S,E |
| INV-001 | R2 | Must | Tax invoices and credit notes. | GST-compliant invoices for subscription and recharge, sequential numbering per financial year, immutable, credit notes for refunds, PDFs stored as authenticated Cloudinary assets [NEEDS LEGAL REVIEW]. | US-120 | I,D |
| INV-002 | R1 | Must | Invoicing production gate. | Live payments cannot be enabled until INV-001 (or the legally required subset) is approved and complete (PG-2). | US-120 | U,D |

### 3.10 Media (MEDIA): Cloudinary
| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| MEDIA-001 | R1 | Must | Server-signed constrained uploads. | Client requests an upload intent (category, filename, declared MIME, size); server checks role, quota and category policy and returns signed params with a fixed public_id (server-generated), folder, resource type, delivery type and allowed formats [VERIFY supported constraints]; **every upload lands as authenticated/private** and is promoted to public only after validation (public categories only); SVG and other active content are disallowed for public categories; the API secret is never exposed. | US-070 | I,S |
| MEDIA-002 | R1 | Must | Server-side completion verification. | An asset record becomes `quarantined` only after the server confirms the upload via signed notification or Admin API lookup [VERIFY mechanism]; browser-reported metadata and ownership are ignored. | US-070 | I,S |
| MEDIA-003 | R1 | Must | Content validation. | Actual resource type, format and bytes (from Cloudinary metadata) checked against category policy; mismatch → `rejected` and the asset deleted. | US-070 | I,S |
| MEDIA-004 | R1 | Must | Malware scanning, fail-closed. | Categories requiring scan (documents, customer attachments, audio/video uploads [PROVISIONAL]) remain quarantined until the pluggable scanner reports clean; scanner unavailable → stays quarantined + alert; never silently bypassed (U-13). CR-007 (D-057): the simulated scanner is refused by configuration in staging and production; real scanning is verified in staging before the security and deployment gates. | US-070 | I,S,R |
| MEDIA-005 | R1 | Must | Authenticated delivery. | Confidential categories are served only after an authorization check, through an authorized backend streaming proxy (default) or an expiring private download URL (≤ 5 min [PROVISIONAL]); Cloudinary signed delivery URLs are never handed to clients for confidential assets because they do not expire, and token-based expiry needs a higher plan (verified 02-12-2026, PROVIDER_FACTS C2); public delivery only for explicitly public categories after validation and promotion (e.g. org logo). | US-072 | I,S |
| MEDIA-006 | R1 | Must | Media library. | List, filter, preview, usage references, size, status; tenant-scoped. | US-070 | E |
| MEDIA-007 | R1 | Must | Outbound media to WhatsApp. | Worker fetches the validated asset server-side and uploads it to the provider (or uses a short-lived link if verified as safe [VERIFY]); provider media ID cached with expiry [VERIFY validity]. | US-071 | I,S |
| MEDIA-008 | R1 | Must | Inbound media ingestion. | Worker downloads the provider media using the provider token only from allow-listed provider hosts, with size and time bounds, then stores it as an authenticated Cloudinary asset (idempotent per provider media ID); provider URLs and tokens are never logged or exposed. | US-072 | I,S |
| MEDIA-009 | R1 | Must | Quotas and usage. | Per-plan storage quota enforced before signing and after upload; storage and bandwidth tracked from Cloudinary usage data where available. | US-070 | I |
| MEDIA-010 | R1 | Must | Safe deletion and retention. | Delete → reference check (blocked if used by a scheduled/running campaign or active template) → idempotent Cloudinary delete → tombstone; retention for customer attachments (default 12 months [PROVISIONAL]). | US-073 | I,C |
| MEDIA-011 | R1 | Must | Orphan and quarantine cleanup. | Unconfirmed or abandoned user upload intents expire after 1 h and their uploads are deleted; assets awaiting a scan verdict are **never** deleted for timing reasons (retained, alerted when waiting > 1 h); rejected assets are deleted; orphaned Cloudinary assets reported. | US-073 | I,R |
| MEDIA-012 | R1 | Must | Metadata model. | Stores organizationId, uploadedBy, assetId, publicId, resourceType, deliveryType, MIME, bytes, originalName (sanitized), category, status, checksum where available, provider media mappings + expiry, timestamps. | US-070 | U,D |
| MEDIA-013 | R1 | Must | Provider failures never destroy customer files. | D-081 (6e review M1): a storage answer other than "does not exist" (rate limit, rejected or rotated credentials, timeout, server error) is retried; a quarantined file is rejected for unreadability only on a permanent answer. | US-070 | U,I |
| MEDIA-014 | R1 | Must | No orphaned storage objects after deletion. | D-081 (6e review M2, M3): a signed upload stays valid for an hour, so objects of rejected, expired and deleted assets are deleted again for 75 minutes; concurrent upload intents cannot exceed the organization quota (each intent is re-counted after it is recorded). | US-070 | I |
| MEDIA-015 | R1 | Must | Content validation by actual bytes, and no simulated scanner in staging or production. | D-081 (R58): Office documents are accepted only with the real OOXML structure, any other zip is refused; the media service refuses to start with the simulated scanner in staging or production; the browser may upload only to the storage host named in the page policy. | US-070 | U,I,E |

### 3.11 Reporting (REPORT)
| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| REPORT-001 | R1 | Must | Overview dashboard. | Sent, delivered, read, failed and unknown counts, spend, balance and active campaigns for a period, from authoritative records. | US-080 | I,E |
| REPORT-002 | R1 | Must | Campaign report export. | CSV export, permissioned, tenant-scoped, audited, CSV-injection safe. | US-081 | I,S |
| REPORT-003 | R1 | Must | Usage and spend report. | By day and category with settled vs reserved amounts. | US-080 | I |
| REPORT-004 | R1 | Must | Localization of reports. | Org timezone, DD-MM-YYYY, en-IN number format. | US-080 | U |
| REPORT-005 | R1 | Must | Honest status display. | Pending and unknown shown separately and never counted as delivered. | US-054 | U,E |
| REPORT-010 | R2 | Should | Advanced campaign analytics. | Funnels, campaign comparison, trends. | US-121 | I,E |
| REPORT-011 | R2 | Could | Scheduled and custom reports. | Custom ranges and scheduled email exports. | US-121 | I |

### 3.12 Platform administration (ADMIN)
| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| ADMIN-001 | R1 | Must | Separate admin area. | Distinct route group and authorization layer; `platform_super_admin` with MFA only; tenant users get 404. | US-090 | S,E |
| ADMIN-002 | R1 | Must | Tenant overview. | List and detail: status, plan, subscription, wallet balances, usage, numbers, health. | US-090 | I,E |
| ADMIN-003 | R1 | Must | Tenant suspend and reactivate. | With mandatory reason; audited; effects per TEN-009. | US-090 | I,S |
| ADMIN-004 | R1 | Must | Pricing version management. | Create, verify and activate pricing versions (BILL-022/025); activation re-auth; audited. | US-091 | I,E |
| ADMIN-005 | R1 | Must | Plans and feature flags. | Manage plans and global/plan/org flags; audited. | US-094 | I |
| ADMIN-006 | R1 | Must | Refund and adjustment workflow UI. | Implements BILL-019/020. | US-092 | E,S |
| ADMIN-007 | R1 | Must | Reconciliation cases. | Open, investigate and resolve cases with notes; audited. | US-093 | I,E |
| ADMIN-008 | R1 | Should | Operational visibility. | Queue depth, dead-letter counts, webhook backlog, provider error rates and recent incidents. | US-090 | I |
| ADMIN-009 | R1 | Must | No impersonation; controlled support access. | No login-as-tenant; admin views show operational metadata only; any access to tenant message content or contacts requires a recorded reason (break-glass, U-18) and is audited. | US-090 | S |
| ADMIN-010 | R1 | Must | Admin audit. | Every admin action is in the platform audit log with actor, reason and before/after (redacted). | US-090 | I |

### 3.13 Audit, notifications and platform (AUDIT, NOTIF, PLAT)
| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| AUDIT-001 | R1 | Must | Audit events. | Records auth and security events, membership and role changes, WA connect/disconnect, consent bulk changes, imports and exports, template submit, campaign launch/pause/cancel, payments, refunds, adjustments, pricing, settings, API keys and admin actions with actor, org, action, target, redacted diff, IP, user agent, correlation ID and UTC time. | US-095 | I |
| AUDIT-002 | R1 | Must | Scoped audit viewing. | Owner/admin see their org's log only; super admin sees the platform log; filters and export. | US-095 | I,S |
| AUDIT-003 | R1 | Must | Tamper resistance. | No update or delete API exists; the application DB role for audit is insert-only where feasible; hash-chaining evaluated at Gate 2. | US-095 | S,D |
| NOTIF-001 | R1 | Must | Account notifications via adapter. | Verification, invitation, reset, MFA change, low balance, payment result, subscription state and campaign completion/failure; dev/test use a log/file sink (no real email); no marketing email. | US-063 | I |
| NOTIF-002 | R1 | Should | In-app notification center. | Per-user list, read/unread, links to resources. | US-063 | E |
| PLAT-001 | R1 | Must | Configurable branding. | Product name, logo, colors, support contacts and legal URLs from configuration; no hardcoded "Spectra Connect" strings in UI components. | US-130 | U,M |
| PLAT-002 | R1 | Must | Feature flags. | Global, plan and org flags evaluated server-side; flags can only restrict or enable features and never bypass authorization. | US-094 | U,S |
| PLAT-003 | R1 | Must | Validated configuration. | All env config validated at startup (schema); missing required config fails fast; optional integrations disabled safely; `.env.example` maintained. | — | U |
| PLAT-004 | R1 | Must | Environment and live-mode guard. | Provider mode per environment (mock default in dev/test); live sending and live payments require an explicit flag that is off by default and documented as approval-gated (BR-024). | — | U,I |
| PLAT-005 | R1 | Should | Public pages. | Landing, pricing (configurable content), login/signup, Terms/Privacy placeholders marked NEEDS LEGAL REVIEW; basic SEO metadata; private pages noindex. | — | E,M |

### 3.14 Automation (AUTO), Release 2
| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| AUTO-001 | R2 | Must | Visual flow editor. | React Flow editor with nodes: trigger (keyword, any inbound, API), send text, send template, send media, interactive buttons, condition, delay, add/remove tag, HTTP request, assign agent/handover, end; keyboard-accessible alternatives for key actions. | US-100 | E,M |
| AUTO-002 | R2 | Must | Immutable versions. | Draft vs published; publishing creates an immutable version; runs are bound to their version; rollback republishes an old version as new. | US-101 | U,I |
| AUTO-003 | R2 | Must | Graph validation. | Exactly one trigger; all nodes reachable; required fields set; variable references valid; cycles allowed only through bounded loop counters; publish blocked on errors. | US-100 | U |
| AUTO-004 | R2 | Must | Durable execution. | Run state persisted after each step; delayed steps use durable scheduled jobs; runs resume after restart without repeating completed side effects. | US-103 | I,R |
| AUTO-005 | R2 | Must | Execution budgets. | Max steps per run (default 100), max run duration (default 7 days including delays), max HTTP calls (default 10 per run) and per-org concurrent runs (default 500) [PROVISIONAL]; exceeding terminates the run with a recorded reason. | US-103 | U,I |
| AUTO-006 | R2 | Must | Idempotent node actions. | Each side-effecting step has an idempotency key (runId + stepId + attempt-independent). | US-103 | U,C |
| AUTO-007 | R2 | Must | Trigger resolution. | Deterministic priority when several flows match; one active run per conversation per flow; documented keyword-matching rules. | US-100 | U,I |
| AUTO-008 | R2 | Must | Human handover. | Handover suppresses automation for the conversation until resolved or timeout (configurable). | US-102 | I,E |
| AUTO-009 | R2 | Must | SSRF-safe HTTP node. | HTTPS only by default; DNS-resolved IPs checked against private, loopback, link-local, multicast and metadata ranges (IPv4 + IPv6) at connect time; redirects re-validated (max 3); timeout ≤ 10 s; response ≤ 1 MB; secrets stored encrypted. | US-100 | U,S |
| AUTO-010 | R2 | Must | Run logs. | Per-run step log with redacted inputs/outputs, timings and termination reason; retention per §11. | US-103 | I |
| AUTO-011 | R2 | Must | Same guards as manual sends. | Automation sends pass MSG-008 guards, wallet reservation and rate limits. | US-100 | I,C |

### 3.15 Developer API, OTP, outbound webhooks (API, OTP, HOOK), Release 2
| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| API-001 | R2 | Must | Versioned REST + OpenAPI. | `/api/v1`; OpenAPI 3.1 spec with examples is the contract; docs page; contract tests. | US-111 | I,D |
| API-002 | R2 | Must | API keys. | Org-owned with scopes; grantable scopes per role per PERMISSION_MATRIX; secret shown once; stored as a keyed hash with a public prefix ID; rotation with overlap window; revoke; optional expiry; last-used tracking; creation requires re-auth; when the creator is removed or demoted, their keys are flagged and owners/admins must re-own or revoke within 24 h, otherwise the keys are suspended automatically; audited. | US-110 | U,I,S |
| API-003 | R2 | Must | Idempotency keys. | `Idempotency-Key` on POST stored per org + key for 24 h; same key + same body → original response; same key + different body → 422. | US-111 | I,C |
| API-004 | R2 | Must | Rate limits. | Per key and per org; 429 with `Retry-After`; limits configurable per plan. | US-111 | I,P |
| API-005 | R2 | Must | Consistent errors and pagination. | Error body {code, message, details, requestId}; cursor pagination; no internal details leaked. | US-111 | U,I |
| API-006 | R2 | Must | Endpoints. | POST /messages/send, /messages/template, /otp/send, /otp/verify, /contacts, /campaigns; GET /messages/:id, /templates, /wallet/balance (A10.5); scopes per endpoint. | US-111 | I |
| API-007 | R2 | Must | Async semantics. | Send returns 202 with message ID; status via GET and webhooks. | US-111 | I |
| API-008 | R2 | Must | Tenant from key only. | The organization is derived exclusively from the authenticated key; body/query tenant fields rejected. | US-111 | S |
| API-009 | R2 | Must | API sends pass the same guards. | Every API-initiated send passes MSG-008 guards, BR-028 eligibility and BILL-029 reservation. | US-111 | I,C |
| OTP-001 | R2 | Must | OTP generation and send. | CSPRNG code length 4–8 (default 6); stored only as a keyed HMAC digest; TTL default 5 min (max 10); sent via approved authentication template; never logged. | US-112 | U,S |
| OTP-002 | R2 | Must | OTP verification. | Constant-time compare; single use; max 5 attempts then locked; resend cooldown and cap (default 3 per 15 min per recipient per org); TTL enforced by the application, not database TTL; responses avoid enumeration. | US-112 | U,I,S,C |
| OTP-003 | R2 | Must | OTP billing. | OTP sends reserve and settle as the authentication category at the recipient market's price [VERIFY international authentication pricing]. | US-112 | I |
| OTP-004 | R2 | Must | OTP cost-abuse controls. | Per-org daily OTP spend cap, allowed recipient-country list (default India only), per-recipient and per-IP velocity limits; breaches block further OTP sends and alert. | US-112 | I,S |
| HOOK-001 | R2 | Must | Endpoint registration. | HTTPS URLs only, SSRF checks as AUTO-009, event subscriptions, signing secret shown once, rotate. | US-113 | I,S |
| HOOK-002 | R2 | Must | Signed, retried delivery. | HMAC-SHA256 over timestamp + body with headers; replay window ±5 min (receivers are told to reject older timestamps); exponential backoff for up to 24 h; DLQ; manual redelivery; delivery logs. | US-113 | I,R |
| HOOK-003 | R2 | Must | Event catalog. | message.status, message.inbound, campaign.completed, wallet.low_balance, template.status; versioned payload schemas. | US-113 | I,D |

### 3.16 Authoritative state machines (SM)
These tables are normative; PRD §8 is an informative summary. Any transition not listed is rejected and logged.

| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| SM-001 | R1 | Must | Campaign state machine. | draft→pending_approval (submit, approval on) · draft→scheduled/running (launch, approval off) · pending_approval→approved / draft (reject or edit) · approved→scheduled/running (launch) / draft (edit) · draft, pending_approval, approved→cancelled (no money held) · scheduled→running (start + reservation ok) / failed_insufficient_funds / failed_missed (lateness window exceeded) / cancelled / draft (edit before start) · scheduled→paused (hold by TEN-009 suspension, WA-010 disconnect or user; no funds are reserved yet) · running→paused / completed / cancelled / failed · paused→running (resume, guards re-run; for a never-started campaign only when its start time is reached, reservation succeeds and the lateness window is not exceeded) / scheduled (resume before the start time) / failed_missed (resumed after the lateness window) / failed_insufficient_funds (reservation fails on resume of a never-started campaign) / cancelled (manual or CAM-017) · completed, cancelled, failed→financially_closed (all reservation lines closed). Terminal: financially_closed, failed_insufficient_funds, failed_missed. | US-052, US-053 | U |
| SM-002 | R1 | Must | Message state machine. | queued→submitted / failed (pre-submit guard or non-retryable error) / unknown (ambiguous) · submitted→sent / delivered / read / failed · sent→delivered / read / failed (correction) · delivered→read · unknown→any provider-reported state / failed_unreconciled (admin release after BILL-016 escalation, CR-009) · failed_unreconciled→any provider-reported state (late event; billed per BILL-016 late settlement). Lower-rank events after a higher rank are recorded in history only. | US-054 | U,C |
| SM-003 | R1 | Must | Reservation line state machine. | held→settled (billable event) / released (excluded, unsent, non-billable, delivery-wait deadline per BILL-016, or re-pricing per TPL-008) / pending_reconciliation (when the message becomes `unknown`; this starts the BILL-016 window and the funds **stay held**) · pending_reconciliation→settled (billable event, or admin charge on provider evidence) / released (non-billable outcome, or admin release after the window expired and the line was escalated, CR-009; window expiry alone never releases) · settled→reversed (provider-confirmed non-billable). Closed line states: settled, released, reversed. A campaign reservation is closed (campaign `financially_closed`) when all of its lines are closed. A billable event that arrives after its line was released does **not** reopen the line or the campaign: it is charged as a late settlement keyed by the same per-message settlement key (BILL-014, BILL-016). | US-052 | U,C |
| SM-004 | R1 | Must | Subscription state machine. | pending_payment→active (verified payment) · active→past_due (renewal failure or dispute) · past_due→active (payment) / suspended (grace expiry) · suspended→active (payment) / cancelled · active, past_due→cancelled (owner cancel, effective at period end). cancelled is terminal (a new subscription is required). | US-060, US-064 | U |
| SM-005 | R1 | Must | Payment order state machine (one order, possibly several payments, see SM-009). | created→attempted→paid (a payment matching the order is captured) →credited (recharge credit posted, or subscription period activated) · created, attempted→expired / failed · expired, failed→paid (late capture, FS-45, only if amount, currency and org match; otherwise reconciliation case) · paid→credited is at most once per order (BILL-012). Refunds and disputes are tracked per payment (SM-009), never by changing the order state. | US-061, US-065 | U,C |
| SM-009 | R1 | Must | Payment state machine. | created→authorized→captured / failed · authorized→failed (provider auto-refund or explicit void) · captured, partially_refunded→refund_pending (one open refund at a time) · refund_pending→partially_refunded / refunded / back to the prior state (refund failed) · captured, partially_refunded→disputed→ prior state (won) / lost · refunded and lost are terminal. Cumulative refunds ≤ captured amount. | US-061, US-065, US-093 | U,C |
| SM-006 | R1 | Must | Media asset state machine. | pending_upload→quarantined (server-confirmed) / expired (intent timeout) · quarantined→scanning→available / rejected · quarantined→available (no scan required and validation passed) / rejected (MEDIA-003 validation failure) · available→deleted · rejected→deleted. Promotion to public delivery is an attribute change of an `available` asset, allowed only for public categories after validation (MEDIA-001), and audited. | US-070 | U |
| SM-007 | R1 | Must | Template state machine. | draft→pending (submit) · pending→approved / rejected · rejected→draft (edit) · approved→paused→approved / disabled · any unreferenced→deleted [VERIFY provider states]. | US-031 | U |
| SM-008 | R1 | Must | Membership and organization state machines. | Membership: invited→active / expired / revoked · active⇄suspended · active, suspended→removed. Organization: active⇄suspended · active→pending_deletion→deleted / active (deletion cancelled). | US-005, US-090 | U |

## 4. Business rules
| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| BR-001 | R1 | Must | Available balance is never negative; reserved is never negative. | Enforced by atomic conditional updates and schema validation; concurrency tests with ≥ 50 parallel reservations prove it. | US-062 | U,C |
| BR-002 | R1 | Must | Ledger is append-only. | Corrections only via compensating entries; for every wallet and every bucket, Σ ledger deltas = the materialized bucket balance, and Σ ledger total effects = available + reserved + holds − outstanding (§5 posting table; reconciliation check BILL-024(c)). | US-092 | U,I |
| BR-003 | R1 | Must | Each billable message settles at most once. | Unique settlement key per message. | US-054 | C |
| BR-004 | R1 | Must | Money is integer paise; rates in bps. | No floating-point money anywhere (lint rule + tests). | — | U,D |
| BR-005 | R1 | Must | Price snapshot at reservation. | The price used is the active verified version at reservation time; later price changes do not affect reserved messages. | US-091 | U |
| BR-006 | R1 | Must | Consent requirements. | Business-initiated messages require recorded WhatsApp opt-in covering the template category; marketing requires marketing consent [VERIFY Meta opt-in policy]. | US-023 | U,I |
| BR-007 | R1 | Must | Opt-out effect. | **Approved at Gate 1 (D-024, U-23):** an opt-out (keyword or manual) blocks all business-initiated marketing and utility templates; authentication templates are allowed only when the contact requested the code (R2 OTP API); replies within a service window opened by the contact's own new message remain allowed [VERIFY Meta policy]. | US-024 | U,I |
| BR-008 | R1 | Must | Free-form only inside the service window. | See MSG-001. | US-041 | U |
| BR-009 | R1 | Must | Approved templates only for business-initiated messages. | See TPL-004. | US-031 | U |
| BR-010 | R1 | Must | No launch without full reservation. | See CAM-006. | US-052 | C |
| BR-011 | R1 | Must | Send-blocking conditions. | Sending blocked when: org suspended; subscription in any state other than active or past_due-within-grace (i.e. pending_payment, suspended, cancelled); number disconnected or restricted; outstanding > 0 (BR-029); live mode not enabled in environment. | US-064 | U,I |
| BR-012 | R1 | Must | Past-due grace. | During grace (U-05) sending continues with a banner; after grace → suspended. | US-064 | U,I |
| BR-013 | R1 | Must | Recharge limits. | Minimum ₹500, maximum per transaction configurable (proposed ₹1,00,000) [PROVISIONAL]. | US-061 | U |
| BR-014 | R1 | Must | Credits are non-transferable. | No transfer between orgs; no cash-out except approved refund (D-008). | US-065 | U,S |
| BR-015 | R1 | Must | No automatic credit expiry. | Provisional (D-006); expiry, if later introduced, needs a policy and ledger entry type. | — | D |
| BR-016 | R1 | Must | Refund limits. | Refund ≤ unreserved available, to the original payment instrument, within policy. | US-065 | U,I |
| BR-017 | R1 | Must | Adjustment controls. | Super admin + reason + ticket + re-auth; dual approval above threshold (U-06). | US-092 | I,S |
| BR-018 | R1 | Must | At least one owner per org. | See TEN-004. | US-005 | U |
| BR-019 | R1 | Must | Number belongs to one org. | See WA-004. | US-010 | C |
| BR-020 | R1 | Must | Contact unique per org + E.164. | See CRM-002. | US-020 | C |
| BR-021 | R1 | Must | Cancellation cannot recall submitted messages. | UI and API state this. | US-053 | E |
| BR-022 | R1 | Must | Subscription not payable from credits. | Provisional. | US-060 | U |
| BR-023 | R1 | Must | GST-exclusive display. | Prices shown exclusive of GST; the GST rate and applicability are configuration set only after tax review [NEEDS LEGAL REVIEW]. | US-051 | U,D |
| BR-024 | R1 | Must | Live-mode approval. | Real sends and real payments require environment flag + documented user approval. | — | D,U |
| BR-025 | R1 | Must | Provider category is authoritative for billing. | If the provider bills a different category than estimated [VERIFY], the message is priced from its **snapshot pricing version** at the provider category; any amount above its reservation line is settled from available if sufficient, otherwise added to outstanding (BR-029); a settled message later corrected to a non-billable outcome is reversed by compensating entry only when the provider confirms non-billability [VERIFY]. | US-054 | U,I |
| BR-026 | R1 | Must | Quarantined media is unusable. | Quarantined or rejected assets cannot be delivered, attached or sent. | US-070 | U,S |
| BR-027 | R1 | Must | No impersonation. | See ADMIN-009. | US-090 | S |
| BR-028 | R1 | Must | Send-eligibility decision table. | Every send is evaluated against §4.1 (normative); TEST-002 covers it exhaustively. | US-023, US-041 | U,I |
| BR-029 | R1 | Must | Outstanding balance. | Each wallet has `outstanding ≥ 0` (amounts owed that could not be settled from available). While outstanding > 0, new sends are blocked; any credit to the wallet first settles outstanding in the same transaction (OUTSTANDING_SETTLED). | US-062 | U,C |

### 4.1 Send-eligibility decision table (normative, approved at Gate 1, D-024) [VERIFY Meta policy]
Applies after BR-011 blocking conditions. Free-form requires an open service window; all templates must be approved (TPL-004).

Each template category requires an opt-in for **its own consent scope** (CRM-008: marketing → `marketing`, utility → `utility`, authentication → `authentication`). The table is evaluated per scope: "state" means the contact's current status for the scope of the template being sent.

| Contact state for the template's scope | Free-form reply (window open) | Utility template | Authentication template | Marketing template |
|---|---|---|---|---|
| Opted in for that scope | ✅ | ✅ | ✅ | ✅ |
| Consent unknown for that scope | ✅ (window opened by contact) | ❌ | ⚙ contact-requested OTP only (R2) | ❌ |
| Opted out (any keyword/manual opt-out sets all scopes, CRM-009) / suppressed | ✅ (window opened by the contact's new message) | ❌ | ⚙ contact-requested OTP only (R2) | ❌ |
| Erased / deleted contact | ❌ (a new inbound creates a new contact record) | ❌ | ❌ | ❌ |

Example: a contact opted in for `utility` only can receive utility templates but not marketing or authentication templates (authentication only if contact-requested, R2).

## 5. Subscription and messaging-credit requirements (summary)

Specified in BILL-001…029, INV-001/002, BR-001…029 and SM-003/004/005/009. Key invariants for Gate 2 design:
1. `available ≥ 0`, `reserved ≥ 0`, `holds ≥ 0` (refund_pending + dispute), `outstanding ≥ 0`, and Σ(ledger) = available + reserved + holds − outstanding per wallet.
2. Every money-changing operation is: one MongoDB transaction + unique idempotency key + ledger entry + audit event.
3. Credit only on authoritative, verified, amount-matched capture.
4. Settlement keyed per message; release keyed per reservation line (and generation); TPL-008 re-pricing uses per-batch aggregate RELEASE/RESERVE entries.
5. The pricing version and price are stored on every billed message.
6. No production billing without PG-1, PG-2 and PG-3.

**Ledger posting table (normative).** Each entry records signed deltas per bucket (A available, R reserved, H holds = refund_pending + dispute, O outstanding) and its **total effect** E = ΔA + ΔR + ΔH − ΔO. Invariants: per bucket, Σ deltas = materialized balance; Σ E = A + R + H − O. x > 0 is the entry amount.

| Type | ΔA | ΔR | ΔH | ΔO | E | Notes |
|---|---|---|---|---|---|---|
| RECHARGE_CREDIT | +x | | | | +x | Credit portion only (excl. tax); followed in the same transaction by OUTSTANDING_SETTLED if O > 0 |
| ADJUSTMENT_CREDIT | +x | | | | +x | Same outstanding rule |
| CHARGEBACK_REVERSAL | +x | | | | +x | Same outstanding rule |
| RESERVE | −x | +x | | | 0 | Transfer |
| RELEASE | +x | −x | | | 0 | Transfer; per line (per-batch aggregate only for TPL-008 re-pricing); outstanding rule applies |
| SETTLE | +(line − p) if p ≤ line, else −min(p − line, A) | −line | | +max(0, p − line − A) | −p | p = final price; a late settlement after release has line = 0 |
| SETTLEMENT_REVERSAL | +p | | | | +p | Provider-confirmed non-billable; outstanding rule applies |
| REFUND_HOLD | −x | | +x | | 0 | Transfer |
| REFUND_HOLD_RELEASE | +x | | −x | | 0 | Refund failed; outstanding rule applies |
| REFUND_DEBIT | | | −x | | −x | On verified refund-processed event |
| REFUND_DEBIT (external, no hold) | −min(x, A) | | | +rest | −x | Refund made outside the platform; opens a reconciliation case |
| DISPUTE_HOLD | −y | | +y | | 0 | y = min(credit portion, A) |
| DISPUTE_HOLD_RELEASE | +y | | −y | | 0 | Dispute won; outstanding rule applies |
| CHARGEBACK_DEBIT | −min(z − y, A) | | −y | +(z − y − min(z − y, A)) | −z | z = credit portion lost (y ≤ z); held y is consumed first, then available, then outstanding |
| ADJUSTMENT_DEBIT | −min(x, A) | | | +rest | −x | Super admin, audited |
| OUTSTANDING_CHARGE | | | | +x | −x | Used only when no other type applies |
| OUTSTANDING_SETTLED | −x | | | −x | 0 | x = min(A, O); posted after any credit or release |

"Outstanding rule" = any entry that increases available is followed in the same transaction by OUTSTANDING_SETTLED while O > 0 (BR-029). Every row is property-tested against both invariants (`docs/architecture/BILLING_DESIGN.md`).

## 6. WhatsApp integration requirements (summary)
Specified in WA-001…014, MSG-001…008, TPL-001…007 and CAM-007. Production prerequisites: PG-1 (billing eligibility), verified onboarding mechanism, verified webhook signature scheme, verified limits and pricing. Development uses the mock provider. Phase 6 uses the Meta test number only with explicit approval.

## 7. Cloudinary media requirements (summary)
Specified in MEDIA-001…012 and BR-026. Media categories and proposed policies [PROVISIONAL, to be validated against Cloudinary and Meta limits at Gate 2]:

| Category | Delivery | Scan required | Example |
|---|---|---|---|
| org_logo | public | no (image re-encoded) | Branding |
| campaign_media | authenticated | yes for video/document | Campaign images/videos |
| template_header | authenticated | yes for video/document | Template media |
| customer_attachment | authenticated | yes | Inbound images, docs, audio, video |
| agent_attachment | authenticated | yes | Inbox outbound files |
| invoice_pdf (R2) | authenticated | no (system-generated) | Invoices |

## 8. Security and privacy requirements
| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| SEC-001 | R1 | Must | Deny-by-default server-side authorization. | Every route handler, server action, job and socket handler calls the central policy (role × resource × action × tenant). Status-code policy: 401 unauthenticated; 404 for any object outside the caller's tenant or not visible to their role; 403 for a visible resource where the action is forbidden; 400/422 for validation errors. | all | S,I |
| SEC-002 | R1 | Must | Input validation and output encoding. | Schema validation (Zod) at every boundary; React escaping; no unsanitized HTML rendering of user or customer content. | — | U,S |
| SEC-003 | R1 | Must | Security headers. | CSP (nonce-based where possible), HSTS (prod), X-Content-Type-Options, frame-ancestors none, Referrer-Policy, Permissions-Policy; verified by automated header test. | — | S |
| SEC-004 | R1 | Must | Rate limiting. | Configurable limits with defaults [PROVISIONAL]: login per AUTH-003; invitations 20/org/hour; password reset 5/account/hour; uploads 60/user/hour; exports 10/org/hour; unauthenticated webhook ingress 100 req/s per source IP (verified provider traffic never dropped, only alerted); (R2) API per plan, OTP per OTP-004. | — | I,S |
| SEC-005 | R1 | Must | Secret management. | No secrets in source; `.env.example` only; secret scanning in CI and pre-commit; production secrets in a secret manager (Gate 2/9). | — | S,D |
| SEC-006 | R1 | Must | Encryption. | TLS for all external and DB/Redis connections; provider tokens and webhook secrets encrypted at app level; key rotation procedure documented. | — | S,D |
| SEC-007 | R1 | Must | Dependency and supply-chain hygiene. | Lockfile; dependency audit and SBOM in CI; no unresolved critical/high vulnerabilities in release scope; licenses reviewed. | — | S,D |
| SEC-008 | R1 | Must | Log redaction. | Structured logs with correlation IDs; phone numbers masked, message bodies excluded by default, no tokens, OTPs, passwords, signatures or full provider URLs; tests assert redaction. | — | U,S |
| SEC-009 | R1 | Must | Threat model. | STRIDE threat model over §2.2 boundaries in Phase 2 with mitigations traced to requirements. | — | D |
| SEC-010 | R1 | Must | Object-level authorization test suite. | Automated tests for tenant × role × resource × action, covering horizontal and vertical escalation for every resource type. | all | S |
| SEC-011 | R1 | Must | Webhook ingress hardening. | Raw-body signature verification before parsing (Meta, Razorpay, Cloudinary); body size limits; replay protection via the WA-007 dedup keys and, where the source signs a timestamp, rejection outside ±5 min [VERIFY per source]. | US-040, US-061 | S,I |
| SEC-012 | R1 | Should | Abuse prevention. | Configurable per-org daily send caps with ramp-up for new orgs, plus auto-pause on high block/failure rates (CAM-016) to prevent spam (U-22). | — | I |
| SEC-013 | R1 | Must | File upload safety. | MEDIA-001…005; filenames sanitized; no server-side execution or rendering of uploaded content. | US-070 | S |
| PRIV-001 | R1 | Must | Data inventory and classification. | Phase 2 produces a data inventory (personal, sensitive business, credentials, payment refs, logs) with owners and retention. | — | D |
| PRIV-002 | R1 | Must | Data minimization. | Only fields needed for messaging and billing are collected; optional fields are optional. | — | D |
| PRIV-003 | R1 | Must | Consent evidence retained. | Consent history is retained as evidence for the retention period. | US-023 | I |
| PRIV-004 | R1 | Must | Retention enforcement. | Configurable retention (§11) enforced by scheduled jobs with audit of purges; TTL indexes used only for cleanup, never for authorization or OTP validity. | — | I,R |
| PRIV-005 | R1 | Should | Tenant data export. | Owner can export contacts, consent, conversations metadata and ledger as a downloadable archive (async, expiring link). | US-025 | I |
| PRIV-006 | R1 | Must | Erasure propagation. | Contact erasure propagates to: contact record, conversations and messages (bodies redacted), Cloudinary assets, raw webhook_events, queue/DLQ job payloads, automation run logs (R2), generated exports, notification payloads, caches and search indexes; logs are redacted by design (SEC-008); backups expire per the backup retention, and any restore re-applies erasure tombstones. | US-026 | I |
| PRIV-007 | R1 | Must | Legal documents. | Terms, Privacy Policy, DPA, Acceptable Use Policy and refund policy drafted as placeholders marked NEEDS LEGAL REVIEW; DPDP Act 2023 applicability assessed by qualified review. | — | D |
| PRIV-008 | R1 | Must | No real personal data outside production. | Dev and test use synthetic data only; seed scripts generate synthetic tenants and contacts. | — | D |

## 8a. Verification requirements: risk-based QA matrices (master prompt A10.8)
Each matrix gets a test design in `docs/testing/` documenting parameters, allowed values, constraints, theoretical vs valid combination counts, method, achieved coverage, untested combinations and residual risk; execution results are recorded in `project-management/TEST_REPORT.md`.

| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| TEST-001 | R1 | Must | Tenant × role × resource × action. | Exhaustive over PERMISSION_MATRIX cells plus a cross-tenant variant per resource (SEC-010). | all | S |
| TEST-002 | R1 | Must | Category × template state × consent × window. | Exhaustive decision-table coverage of §4.1 and TPL states (invalid combinations included). | US-041, US-052 | U,I |
| TEST-003 | R1 | Must | Campaign status × wallet balance × queue failure × schedule. | State-transition coverage of SM-001 plus pairwise over balance {0, below estimate, exact, above}, queue failure {none, Redis down, worker crash, provider 5xx} and schedule {now, future, missed}. | US-052, US-053 | I,C,R |
| TEST-004 | R1 | Must | Payment event × duplicate/out-of-order × amount mismatch. | Exhaustive over SM-005 events × {single, duplicate, concurrent, reordered} × {match, mismatch}. | US-061, US-065 | I,C |
| TEST-005 | R2 | Must | Automation trigger × node × restart × timeout. | Pairwise over trigger and node types, with restart at every node type and every budget limit. | US-100, US-103 | I,R |
| TEST-006 | R1 | Must | Media type × size × access × tenant. | Boundary values per category limit; pairwise type × access × tenant; forged-upload and expired-access cases. | US-070, US-072 | I,S |
| TEST-007 | R2 | Must | OTP expiry × retry × reuse. | Exhaustive over {valid, expired} × {attempt 1, 5, 6} × {first use, reuse} × {resend within, after cooldown}. | US-112 | U,S |
| TEST-008 | R1 | Must | Webhook signature × duplicate × ordering. | Per source (Meta, Razorpay, Cloudinary): {valid, invalid, missing, stale timestamp} × {single, duplicate} × {in order, reordered}. | US-040, US-061 | I,S,C |
| TEST-009 | R1 | Must | Recovery drills. | Database restore and media recovery exercised in staging with recorded evidence before production (NFR-011/012). | — | R |

## 9. Non-functional requirements (measurable targets, approved provisionally at Gate 1, D-023)
All targets were **approved provisionally at Gate 1 (D-023)**; they are targets, not measured capacity or SLAs. They are validated by tests in Phases 7–8 using D-011 planning loads.

| ID | Rel | Pri | Requirement | Acceptance criterion | Stories | Verify |
|---|---|---|---|---|---|---|
| NFR-001 | R1 | Must | Availability (production). | 99.5% monthly for dashboard, API and webhook ingress, excluding announced maintenance; single region initially. | — | P,D |
| NFR-002 | R1 | Must | Dashboard API latency. | At 50 concurrent users with D-011 data volumes: p95 ≤ 400 ms reads, ≤ 800 ms writes (excluding provider calls). | — | P |
| NFR-003 | R2 | Must | Public send API latency. | p95 ≤ 500 ms to 202 (enqueue only) at 50 req/s. | — | P |
| NFR-004 | R1 | Must | Webhook acknowledgment. | p95 ≤ 500 ms, p99 ≤ 2 s from receipt to 200 (persist then ack) [VERIFY provider timeout]. | — | P |
| NFR-005 | R1 | Must | Inbox real-time latency. | Inbound message visible to connected agents p95 ≤ 3 s after webhook receipt. | US-040 | P |
| NFR-006 | R1 | Must | Status processing lag. | p95 ≤ 30 s from status webhook to updated reports at 100,000 messages/day (≈ 4 status events per message). | — | P |
| NFR-007 | R1 | Must | Campaign dispatch capacity. | Platform submits a 10,000-recipient campaign to the mock provider (200 ms simulated latency) in ≤ 10 min with the default worker deployment; live throughput is additionally bounded by provider limits. | — | P |
| NFR-008 | R1 | Must | Frontend performance. | Core Web Vitals p75 on key dashboard pages: LCP ≤ 2.5 s, INP ≤ 200 ms, CLS ≤ 0.1 (mid-range mobile profile, lab + field where available). | — | P |
| NFR-009 | R1 | Must | Accessibility. | WCAG 2.2 AA: zero serious/critical automated axe findings on key pages; manual keyboard and screen-reader checklist passed for core journeys J1–J8. | — | E,M |
| NFR-010 | R1 | Must | Browser and device support. | Latest two major versions of Chrome, Firefox, Edge and Safari; 360 px minimum width without horizontal scroll. | — | E,M |
| NFR-011 | R1 | Must | Database backup and recovery (production). | RPO ≤ 1 h, RTO ≤ 4 h; restore test before launch and quarterly with recorded evidence; requires a paid backup tier (cost estimate before Gate 7) [VERIFY Atlas tier capabilities]; dev has no backup guarantee (A-08). | — | R,D |
| NFR-012 | R1 | Must | Media recoverability. | Media RPO ≤ 24 h via a Cloudinary backup feature or secondary copy (U-12); restore of a sample verified. | — | R,D |
| NFR-013 | R1 | Must | Job reliability. | No accepted job lost on worker crash (outbox + persistent queue); retries ≤ 5 with exponential backoff and jitter; DLQ with alert; DLQ items replayable. | — | R |
| NFR-014 | R1 | Must | Graceful shutdown. | On SIGTERM workers stop taking jobs and finish or safely park in-flight jobs within 30 s. | — | R |
| NFR-015 | R1 | Must | Tenant fairness. | When ≥ 2 orgs have pending dispatch work, no single org receives > 50% (configurable) of platform dispatch capacity. | — | P,C |
| NFR-016 | R1 | Must | Scalability. | Web and workers are stateless and horizontally scalable; indexes support 1,000,000 contacts and ~36.5 M messages/year with NFR-002 query targets; message archival strategy defined at Gate 2. | — | P,D |
| NFR-017 | R1 | Must | Code quality and coverage. | TypeScript strict, lint and type check clean; line + branch coverage ≥ 90% for billing, authorization and consent modules, ≥ 70% overall. | — | U,D |
| NFR-018 | R1 | Must | Observability. | Liveness/readiness endpoints; structured JSON logs; metrics for latency, error rate, queue depth, DLQ, webhook failures and reconciliation mismatches; alerts defined for each. | — | I,D |
| NFR-019 | R1 | Must | Localization. | en-IN, INR (₹1,999.00 and lakh grouping), DD-MM-YYYY, org timezone, UTC storage; DST-safe scheduling. | — | U |
| NFR-020 | R1 | Must | Cost control. | Dev runs at ₹0 on free tiers; production cost estimate with scaling options presented before any paid service request. | — | D |
| NFR-021 | R1 | Must | Maintainability. | Modular monolith with module boundaries enforced (lint rules); provider adapters isolated; ADRs for major decisions. | — | D |
| NFR-022 | R1 | Must | Settlement throughput under contention. | 10,000 settlements against a single wallet (one campaign) complete within 10 min with no invariant violation and bounded transaction retries (design may aggregate per batch with per-message idempotency keys). | — | P,C |

## 10. Failure scenarios and edge cases
| ID | Scenario | Required behavior | Reqs |
|---|---|---|---|
| FS-01 | Two campaign launches race for the same remaining balance | Exactly one reservation succeeds; the other is rejected with shortfall | BILL-013, BR-001 |
| FS-02 | Razorpay webhook delivered twice / concurrently | Single credit | BILL-012 |
| FS-03 | Payment webhook arrives before checkout callback, or the customer closes the browser before the callback | Credited once by whichever of webhook or server-side API fetch confirms `captured` first; the sweeper catches orders with no callback; later signals are no-ops | BILL-011/012 |
| FS-04 | Webhook amount differs from order amount | No credit; reconciliation case + alert | BILL-011, BILL-024 |
| FS-05 | Worker crashes after provider accepted a message but before persisting the ID | Message marked unknown on recovery; no resend; resolved by status webhook or reconciliation | MSG-005, CAM-014 |
| FS-06 | Provider timeout on send | unknown; reservation held; reconciliation window | MSG-005, BILL-016 |
| FS-07 | Status `read` arrives before `delivered` | State = read; delivered recorded in history; billing settles once | MSG-002, BILL-014 |
| FS-08 | Status webhook for unknown message ID | Parked and re-correlated; flagged after window | MSG-003 |
| FS-09 | Contact opts out mid-campaign | Remaining messages to the contact excluded at dispatch | CRM-011 |
| FS-10 | Template paused by provider mid-campaign | Campaign auto-pauses; remaining reservation retained until resume/cancel | TPL-004 |
| FS-11 | Number restricted / quality drops mid-campaign | Dispatch stops for that number; campaign paused; owner notified | WA-009, CAM-016 |
| FS-12 | Provider rate-limit (throughput) errors | Backoff and retry within bounds; not marked failed | WA-011/012 |
| FS-13 | Wallet insufficient at scheduled start | Campaign failed_insufficient_funds; notification; no partial dispatch | CAM-006 |
| FS-14 | Pricing version changes during running campaign | Already-reserved messages keep the snapshot price | BR-005 |
| FS-15 | Late billable event after reservation was released | Late settlement from available, shortfall to outstanding; sending blocked while outstanding > 0 | BILL-016 |
| FS-16 | Provider bills a higher category than estimated | Settle within reservation; excess → outstanding charge; reconciliation case | BR-025 |
| FS-17 | Refund requested while funds are reserved; refund fails at provider; refund issued from the Razorpay dashboard | Limited to unreserved available via refund_pending hold; failure releases the hold; external refunds are ingested as debit + reconciliation case | BR-016, BILL-019 |
| FS-18 | Chargeback after credits consumed | Shortfall to outstanding; sending blocked; admin review | BILL-021 |
| FS-19 | Two orgs try to connect the same number | One succeeds; the other receives a conflict | WA-004 |
| FS-20 | Webhook for a disconnected / unmapped number | Quarantined, not attached to any tenant; alert | WA-008 |
| FS-21 | Invalid webhook signature | 401; no persistence beyond a security log; alert on spikes | WA-006, SEC-011 |
| FS-22 | CSV with mixed valid/invalid rows, duplicates, formula payloads, BOM, 0 rows, over quota | Preview reports each class; over-quota import refused before commit; formulas neutralized on export | CRM-003/004/014 |
| FS-23 | Upload with spoofed MIME / oversized / disallowed type | Rejected after server-side metadata check; asset deleted | MEDIA-003 |
| FS-24 | Upload interrupted / never confirmed | Intent expires; orphan cleanup | MEDIA-011 |
| FS-25 | Malware scanner unavailable | Assets stay quarantined; alert; no bypass | MEDIA-004 |
| FS-26 | Delete media used by a scheduled campaign | Blocked with references listed | MEDIA-010 |
| FS-27 | Expired media access / other tenant's asset ID | Expired access is refused; another tenant's asset returns 404; no content | MEDIA-005, SEC-010 |
| FS-28 | User removed while connected to inbox socket | Session revoked and socket disconnected within 60 s | AUTH-007, INBOX-002 |
| FS-29 | Last owner tries to leave or demote themself | Rejected | TEN-004 |
| FS-30 | Admin tries to grant owner role | Rejected (vertical escalation) | TEN-004, SEC-010 |
| FS-31 | Redis unavailable | Web stays up; sends/campaign actions return a clear "temporarily unavailable"; outbox retains intents; recovery dispatches pending work | MSG-004, NFR-013 |
| FS-32 | MongoDB primary failover | Transactions retried with bounded retries on transient errors; no partial money updates | BILL-010 |
| FS-33 | Scheduled campaign time passes while workers are down | Started on recovery if within a configurable lateness window (default 1 h); otherwise failed_missed with notification | CAM-011 |
| FS-34 | Clock skew between servers | Server UTC from a single source; schedule decisions use DB/server time, never client time | CAM-011 |
| FS-35 | Subscription lapses mid-campaign | At suspension the running campaign pauses; reservation retained | BR-011 |
| FS-36 | (R2) Automation infinite loop / runaway HTTP node | Budgets terminate the run | AUTO-005 |
| FS-37 | (R2) HTTP node URL resolving to 169.254.169.254 or a private IP, or a redirect to one | Blocked | AUTO-009 |
| FS-38 | (R2) OTP brute force / reuse / expired | Locked after 5 attempts; reuse rejected; expiry enforced in app | OTP-002 |
| FS-39 | (R2) Same Idempotency-Key with a different body | 422 | API-003 |
| FS-40 | Message to an invalid or non-WhatsApp number | Provider failure mapped as non-retryable; reservation line released if non-billable | WA-012, BILL-015 |
| FS-41 | Meta access token revoked or WABA disabled externally mid-campaign | Account-level auth errors classified non-retryable; dispatch for that number stops; campaign paused; owner notified; reservation lines retained | WA-012, CAM-008 |
| FS-42 | Meta API outage (sustained 5xx) | Bounded retries, then circuit breaker pauses dispatch; messages stay queued (not failed) until the retry budget expires; campaign auto-paused | WA-012, NFR-013 |
| FS-43 | Cloudinary outage while fetching campaign media | Messages wait with bounded retries, then the campaign pauses; nothing is sent without its media | MEDIA-007 |
| FS-44 | Razorpay order-create timeout | Client gets a retryable error; order creation is idempotent per client request key; orphan orders reconciled | BILL-011, BILL-024 |
| FS-45 | Payment captured after the order expired or was abandoned | Credited via webhook or sweeper if amount matches; otherwise reconciliation case | BILL-011 |
| FS-46 | Email provider failure | Notifications queued and retried with DLQ; core flows not blocked | NOTIF-001 |
| FS-47 | Webhook burst / processing backlog | Ingress keeps persisting and acknowledging; processors apply backpressure; lag alert raised | WA-007, NFR-006 |
| FS-48 | Redis data loss resets rate-limit counters | Conservative fallback limits until the window is rebuilt from MongoDB send records; provider limits never exceeded | WA-011 |
| FS-49 | Hot-wallet write contention during a 10,000-message campaign | Batched settlement with per-message idempotency; transient conflicts retried within bounds | NFR-022, BILL-014 |
| FS-50 | Deployment during a running campaign | Graceful shutdown parks jobs; resumed on new workers without duplicates | NFR-014, CAM-014 |
| FS-51 | DLQ replay of financial events | Idempotency keys make replay a no-op for already-applied events | BILL-012, BILL-014 |
| FS-52 | Partial completion (campaign cancelled or failed midway) | Report shows per-state counts; reservation lines close individually; reconciliation verifies totals | BILL-015, BILL-024 |

## 11. Data retention defaults [PROVISIONAL, U-11, NEEDS LEGAL REVIEW]
| Data | Proposed retention |
|---|---|
| Message content (bodies) | 12 months, then redacted (metadata kept for billing/reporting) |
| Customer attachments (Cloudinary) | 12 months |
| Raw webhook events | 30 days |
| Automation run logs (R2) | 90 days |
| Audit logs | 2 years (financial audit events: same as the ledger) |
| Financial ledger, payments, invoices | 8 years (statutory period to be confirmed) |
| OTP challenges (R2) | Purged 24 h after expiry |
| Import error reports | 7 days |
| Deleted org data | Purged 30 days after deletion request, except legally retained records |

## 12. Assumptions and unresolved decisions

### 12.1 Assumptions
| ID | Assumption |
|---|---|
| A-01 | R1 offers a single subscription plan; no proration or plan changes. |
| A-02 | Primary market is India; recipients may be in other markets, priced per recipient market from the pricing version. |
| A-03 | English-only UI (A4: multi_language false). |
| A-04 | One WhatsApp number per org in R1 (data model supports more). |
| A-05 | End customers (contacts) have no login. |
| A-06 | Dev and test use synthetic data only. |
| A-07 | A Meta developer app and test number will be available for Phase 6 sandbox testing (with approval). |
| A-08 | MongoDB Atlas free tier provides a replica set with multi-document transactions but no backup guarantee and limited storage, so it suits dev only [VERIFY at Gate 2]. |
| A-09 | Email in dev/test goes to a log/file sink; a provider is selected at Gate 2. |
| A-10 | One developer; independent reviews are performed by separate reviewer agents plus the project owner. |
| A-11 | No free trial in R1; prospective customers evaluate via demo/sandbox (U-10). |
| A-12 | Realtime transport (Socket.IO vs SSE) is decided at Gate 2 (U-15); requirements are transport-agnostic. |

### 12.2 Unresolved decisions
| ID | Decision needed | Proposed default | Needed by |
|---|---|---|---|
| U-01 | Managed-billing path: Meta Solution Partner credit line vs authorized BSP (B2) | Keep adapter-agnostic; production blocked | Before production (PG-1) |
| U-02 | GST treatment: rate, point of taxation (recharge vs consumption), invoice obligations | Configurable; NEEDS LEGAL REVIEW | Before real payments |
| U-03 | Legal treatment of prepaid credits (RBI PPI applicability) | Non-transferable service credits | Before real payments |
| U-04 | Refund policy content (eligibility, window, fees) | Unreserved balance only, admin-approved | Before real payments |
| U-05 | Past-due grace period | 7 days | **Approved (provisional) at Gate 1, D-027** |
| U-06 | Dual-approval threshold for adjustments (requires ≥ 2 super admins) | Above ₹10,000, configurable; single approver allowed while only one admin exists, flagged in audit | Gate 2 |
| U-07 | Rounding rule for percentage markup | Round up to next paise per message | Gate 2 |
| U-08 | Razorpay Subscriptions API vs per-period orders | Evaluate at Gate 2 | Gate 2 |
| U-09 | Plan changes / proration | Not in R1 | R2 planning |
| U-10 | Free trial | None in R1 | Before launch |
| U-11 | Retention periods (§11) | As proposed | **Approved (provisional) at Gate 1, D-026**; legal review before production |
| U-12 | Media backup approach and production RPO/RTO budget | Cloudinary backup feature or secondary copy, cost-estimated | Gate 2 / Phase 9 |
| U-13 | Malware scanner (paid add-on vs ClamAV worker) | Isolated ClamAV worker evaluation | Gate 2 |
| U-14 | Auth library (Auth.js vs Better Auth) | ADR at Gate 2 | Gate 2 |
| U-15 | Realtime transport | Evaluate at Gate 2 | Gate 2 |
| U-16 | Account email provider | Free tier provider evaluated at Gate 2 | Gate 2 |
| U-17 | Production hosting | Cost estimate before Phase 9 | Phase 9 |
| U-18 | Break-glass support access policy (who, notification to tenant owner) | Reason required + audit + owner notification | Gate 2 |
| U-19 | Can marketers export contacts? | No by default; owner can grant via setting | **Approved at Gate 1, D-027** |
| U-20 | Opt-out/opt-in keyword lists, languages, confirmation message | STOP/UNSUBSCRIBE and START; English | **Approved at Gate 1, D-027** |
| U-21 | Reservation buffer for possible category reclassification | Reserve at the template's current provider category price, with no buffer; reclassification handled by TPL-008 and BR-025 | **Approved at Gate 2, D-032** |
| U-22 | New-org sending ramp/caps | Configurable caps; defaults at Gate 2 | Gate 2 |
| U-23 | Whether opted-out contacts may still receive utility/authentication messages | As in BR-007 / §4.1: utility blocked; authentication only when contact-requested [VERIFY policy] | **Approved at Gate 1, D-024**; Meta policy check at Gate 2 |
| U-24 | Paused-campaign auto-cancel period | 14 days (CAM-017) | **Approved at Gate 1, D-027** |

## 13. External facts to verify (with official sources and retrieval dates, at Gate 2 unless stated)

**Status 02-12-2026:** verified, partially verified and unverified items with sources are recorded in `docs/architecture/PROVIDER_FACTS.md`. Remaining open: Meta utility/authentication after opt-out (NEEDS LEGAL REVIEW), Meta webhook timeout, full template and quality enums, Razorpay UPI AutoPay limits, Upstash connection limit, Atlas Free transactions (Phase 4 smoke test), legal/tax items. Re-verify before Phase 6 and before production.
| Area | Item |
|---|---|
| Meta | Service-window duration and rules; template categories, component limits and review states; opt-in and opt-out policy; messaging limits and throughput model; quality rating fields; webhook signature header and algorithm; webhook response timeout; Embedded Signup / Tech Provider / Solution Partner eligibility and credit-line mechanism; supported media types and sizes; media ID validity; inbound media URL validity; pricing model, rate card, billable-event rules and pricing fields in status webhooks (before production billing) |
| Razorpay | Orders, payments, checkout signature scheme, webhook signature, Subscriptions API, refunds, disputes, test-mode capabilities, auto-capture settings |
| Cloudinary | Signed upload parameters and constraints, authenticated/private delivery and signed URL expiry, upload notification signature, free-tier quotas, backup feature, malware-scan add-on availability and cost |
| MongoDB Atlas | Free-tier limits (storage, connections, ops), transaction support, backup availability |
| Redis provider | BullMQ compatibility, TLS, connection and command limits, memory, eviction policy (must be `noeviction` for BullMQ [VERIFY]), free-tier restrictions |
| Auth | Auth.js vs Better Auth capabilities (D-017) |
| Legal / tax | GST, RBI PPI, DPDP Act 2023, record-retention periods, invoice rules (qualified review) |

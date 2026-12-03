# Spectra Connect — Data Model, Indexes and Transaction Boundaries

| Field | Value |
|---|---|
| Version | 0.1 (Phase 2 draft for Gate 2) |
| Date | 02-12-2026 |
| Database | MongoDB replica set (Atlas M0 in dev, D-012), Mongoose ODM (ADR-003) |
| Related | [HLD](HLD.md) · [Billing design](BILLING_DESIGN.md) · [LLD](LLD.md) |

## 1. Conventions

- **Ownership classes.** `G` = global/platform (no `organizationId`); `T` = tenant-owned (`organizationId` required, first field of every compound index, enforced by the tenant plugin, LLD §3).
- **IDs.** MongoDB `ObjectId` for `_id`. External identifiers (provider IDs) are stored as strings with explicit unique indexes and scope.
- **Money.** `Int64` (`Long`) paise for all INR amounts; pricing in "micro-paise" (1/10,000 paise, `Long`) (BILL-022); rates in bps (`Int32`). No `Double`/`Decimal128` for money (BR-004).
- **Time.** All timestamps are BSON `Date` in UTC. Every collection has `createdAt` and `updatedAt`.
- **Schema version.** Every document has `schemaVersion` (`Int32`). Migrations are forward-only scripts run by `packages/database` with a `migrations` log collection.
- **State fields.** Every state-machine document has `status` and `version` (`Int32`, optimistic concurrency). Transitions use conditional updates `{_id, status: from, version}` (LLD §6).
- **Soft vs hard delete.** Tenant content uses hard delete or redaction per retention; financial and audit collections are never deleted by the application.
- **TTL indexes** are used only for cleanup of data whose validity is enforced elsewhere (PRIV-004). Never for authorization or OTP validity.

## 2. Entity relationship overview

```mermaid
erDiagram
  USER ||--o{ MEMBERSHIP : has
  ORGANIZATION ||--o{ MEMBERSHIP : has
  ORGANIZATION ||--|| WALLET : owns
  ORGANIZATION ||--o{ SUBSCRIPTION : has
  ORGANIZATION ||--o{ WHATSAPP_NUMBER : owns
  WHATSAPP_ACCOUNT ||--o{ WHATSAPP_NUMBER : contains
  ORGANIZATION ||--o{ CONTACT : owns
  CONTACT ||--o{ CONSENT : has
  CONTACT ||--o{ CONVERSATION : has
  CONVERSATION ||--o{ MESSAGE : contains
  ORGANIZATION ||--o{ TEMPLATE : owns
  CAMPAIGN ||--o{ CAMPAIGN_RECIPIENT : snapshots
  CAMPAIGN_RECIPIENT ||--o| MESSAGE : produces
  CAMPAIGN ||--o| RESERVATION : holds
  RESERVATION ||--o{ CAMPAIGN_RECIPIENT : "lines (embedded)"
  WALLET ||--o{ LEDGER_ENTRY : records
  WALLET ||--o{ RESERVATION : holds
  PAYMENT_ORDER ||--o{ PAYMENT : receives
  PAYMENT ||--o{ REFUND : has
  PAYMENT ||--o{ DISPUTE : has
  PRICING_VERSION ||--o{ MESSAGE : "priced by (snapshot)"
  ORGANIZATION ||--o{ MEDIA_ASSET : owns
  ORGANIZATION ||--o{ AUDIT_LOG : scopes
```

## 3. Collections

### 3.1 Identity and tenancy

> **Phase 5a change (ADR-004 spike):** identity collections are owned by Better Auth: `user` (replaces `users`), `session` (replaces `sessions`), `account` (credential hashes), `verification` (replaces `auth_tokens` for verify/reset), `twoFactor`, `rateLimit`. Our own fields (super-admin flag, re-auth timestamps, lockout counters) are added in 5b via Better Auth's `additionalFields` or a `user_security` side collection. Org audit entries live in `audit_logs` (tenant-guarded, insert-only); platform-scope entries in a separate `platform_audit_logs` collection instead of a mixed `scope` field.

| Collection | Class | Key fields | Indexes (U = unique) | Retention |
|---|---|---|---|---|
| `users` | G | email (lowercased), emailVerifiedAt, passwordHash (argon2id), status (active, suspended, deleted), mfa {totpSecretEnc, enabledAt, recoveryCodeHashes[]}, isPlatformSuperAdmin, lastLoginAt | U `{email}` (partial: status ≠ deleted) | Until account deletion (AUTH-014); pseudonymised ID kept in audit |
| `sessions` | G | userId, tokenHash, activeOrganizationId, mfaVerifiedAt, reauthAt, ip, userAgent, createdAt, lastSeenAt, absoluteExpiresAt, revokedAt, revokeReason | U `{tokenHash}`; `{userId, revokedAt}`; TTL on `absoluteExpiresAt` (cleanup only, validity checked in code) | Expiry + 30 d |
| `auth_tokens` | G | purpose (verify_email, reset_password, email_change, email_revert, invitation), tokenHash, userId/email, expiresAt, usedAt | U `{tokenHash}`; TTL `expiresAt` + 7 d (cleanup only) | 7 d after expiry |
| `organizations` | G (root of tenant) | name, slug, country, timezone, defaultCountryCode, status (active, suspended, pending_deletion, deleted), billingMode (managed, direct; BILLING_DESIGN §11), sendingLimits {dailyCap, rampStage} (SEC-012), settings {lowBalanceThresholdPaise, campaignApprovalRequired, marketerExportEnabled, optOutKeywords[], optInKeywords[], businessHours}, planId, branding, suspension {reason, at, by} | U `{slug}` | Purge per TEN-010 except legal records |
| `memberships` | T | organizationId, userId, role, status (invited, active, suspended, removed, expired, revoked), invitedBy, grantedBy, version | U `{organizationId, userId}`; `{userId, status}` | Kept (audit trail) |
| `invitations` | T | organizationId, email, role, tokenHash, expiresAt, status, invitedBy | U `{tokenHash}`; `{organizationId, email, status}` | 90 d |

### 3.2 WhatsApp

| Collection | Class | Key fields | Indexes | Notes |
|---|---|---|---|---|
| `whatsapp_accounts` | T | organizationId, provider (`mock`, `meta-cloud`), wabaId, businessId, accessTokenEnc (AES-256-GCM, key ID), tokenExpiresAt, status, connectedBy | U `{provider, wabaId}` partial `status: active` (WA-004); `{organizationId}` | Token never returned to clients (WA-005) |
| `whatsapp_numbers` | T | organizationId, accountId, portfolioId (business portfolio; messaging limits are per portfolio, PROVIDER_FACTS M9), provider, phoneNumberId, displayPhone, verifiedName, qualityRating, portfolioMessagingLimit, nameStatus, restrictions, throughputLimitMps (config), status (connected, disconnected, restricted), healthSyncedAt | U `{provider, phoneNumberId}` partial `status ≠ disconnected` (WA-004, WA-008 mapping); `{organizationId, status}` | The webhook tenant mapping reads only this collection |

### 3.3 Contacts and consent

| Collection | Class | Key fields | Indexes | Notes |
|---|---|---|---|---|
| `contacts` | T | organizationId, phoneE164 (optional when only a BSUID is known, CRM-016), phoneHash (HMAC), bsuids [{portfolioId, bsuid}], name, email, language, customFields {}, tags[], groupIds[], consentSummary {marketing, utility, authentication} (derived cache), optedOut, lastInboundAt, erasedAt | U `{organizationId, phoneE164}` (partial: phoneE164 exists, erasedAt null) (CRM-002); U `{organizationId, bsuids.portfolioId, bsuids.bsuid}` (partial: exists, erasedAt null) (CRM-016); `{organizationId, tags}`; `{organizationId, name}` (collation en, strength 2); `{organizationId, phoneE164}` prefix search; `{organizationId, lastInboundAt}`; `{organizationId, createdAt}` | Erasure redacts in place and sets `erasedAt` (CRM-013) |
| `consents` | T | organizationId, contactId, phoneHash, scope (marketing, utility, authentication), status (opted_in, opted_out, unknown), source, evidenceNote, actorId, at | `{organizationId, contactId, scope, at: -1}` | Append-only (CRM-008); kept after erasure in minimal form (no PII) |
| `suppressions` | T | organizationId, phoneHash, reason, at, actorId | U `{organizationId, phoneHash}` | No raw phone (CRM-010) |
| `contact_groups` | T | organizationId, name, memberCount | U `{organizationId, name}` | Membership stored on contact.groupIds |
| `segments` | T | organizationId, name, filter (validated AST) | U `{organizationId, name}` | Evaluated at launch (CRM-006) |
| `custom_field_definitions` | T | organizationId, key, label, type, options | U `{organizationId, key}` | ≤ 25 per org |
| `import_jobs` | T | organizationId, status, mapping, consentDeclaration, counts, errorReportAssetId, createdBy | `{organizationId, createdAt}` | Error report 7 d; source file not retained (CRM-003) |

### 3.4 Templates, messaging, inbox

| Collection | Class | Key fields | Indexes | Notes |
|---|---|---|---|---|
| `templates` | T | organizationId, accountId, name, language, category (requested), providerCategory, components (validated), status (SM-007), providerTemplateId, rejectionReason, version | U `{organizationId, accountId, name, language}`; `{organizationId, status}` | Component limits come from `provider_limits` config (TPL-001) |
| `conversations` | T | organizationId, contactId, numberId, status (open, pending, resolved), assigneeId, lastMessageAt, lastInboundAt, windowExpiresAt (derived, [VERIFY] rule), unreadBy {userId: count} | U `{organizationId, numberId, contactId}`; `{organizationId, status, lastMessageAt: -1}`; `{organizationId, assigneeId, status}` | One conversation thread per contact per number |
| `messages` | T | organizationId, conversationId, contactId, numberId, provider, recipient {phoneE164?, bsuid?, portfolioId} (CRM-016), direction (in, out), type, body (redactable), mediaAssetId, templateRef {id, name, language, category}, origin {kind: campaign, inbox, single, api, otp, automation, test; refId}, idempotencyKey, status (SM-002), statusHistory[] (bounded, see note), providerMessageId, error {class, code}, billing {pricingVersionId, category, market, unitPriceMicroPaise, pricePaise, reservationRef, billable, settlementState, settledAt, deliveryDeadlineAt}, dispatch {attemptAt, leaseId, callbackData}, version | U `{organizationId, idempotencyKey}`; U `{provider, providerMessageId}` partial (exists); `{organizationId, conversationId, createdAt: -1}`; `{organizationId, origin.kind, origin.refId, status}`; `{organizationId, createdAt}`; `{billing.settlementState, organizationId}` partial (settlementState = pending); `{dispatch.callbackData}` partial (exists) for re-correlation (LLD §8) | Bodies redacted after 12 months (D-026); archived after 13 months (ADR-011). statusHistory capped at 20 entries; overflow goes to `message_status_events` |
| `message_status_events` | T | organizationId, messageId, providerMessageId, status, providerTimestamp, pricing (raw, normalized), receivedAt | `{organizationId, messageId}`; TTL 90 d | Raw history for disputes and debugging |
| `parked_status_events` | G (tenant unknown until matched) | provider, providerMessageId, callbackData, eventId, payloadRef, firstSeenAt, attempts, matchedOrganizationId | `{provider, providerMessageId}`; `{callbackData}`; TTL 7 d (cleanup only) | MSG-003 re-correlation, flagged after 15 min |
| `notes`, `quick_replies` | T | organizationId, conversationId / shortcut, body, authorId | `{organizationId, conversationId, createdAt}`; U `{organizationId, shortcut}` | INBOX-005/006 |

### 3.5 Campaigns

| Collection | Class | Key fields | Indexes | Notes |
|---|---|---|---|---|
| `campaigns` | T | organizationId, name, numberId, templateId, audience, variableMapping, mediaAssetId, schedule {at, timezone}, status (SM-001), approval {state, by, at, comment}, launchAttemptId, committedAttemptId, lineGeneration, repricing {targetGeneration, state, shortfallPaise}, pauseReason, estimate {eligible, excludedByReason, totalPaise, pricingVersionId}, reservationId, counters {queued, submitted, sent, delivered, read, failed, unknown, excluded}, pausedAt, version | `{organizationId, status, updatedAt: -1}`; `{status, schedule.at}` (scheduler, platform query; status first is intentional: platform-wide scan of due campaigns) | Counters updated via `$inc` from processors; reports recompute from messages (REPORT rules) |
| `campaign_recipients` | T | organizationId, campaignId, launchAttemptId, contactId, recipient {phoneE164?, bsuid?, portfolioId} (snapshot, CRM-016), variables (resolved), state (pending, excluded, dispatching, submitted, done), dispatchLeaseId, dispatchLeaseUntil, exclusionReason, messageId, line {generation, amountPaise, unitPriceMicroPaise, pricingVersionId, category, market, status (SM-003: held, settled, released, pending_reconciliation, reversed), deadlineAt, closedAt} (re-pricing updates lines eagerly, BILLING_DESIGN §4.3) | U `{campaignId, launchAttemptId, contactId}` (CAM-012: one snapshot per committed attempt; the runner reads only `campaign.committedAttemptId`); `{organizationId, campaignId, launchAttemptId, state, _id}` (runner cursor); `{campaignId, line.status}`; `{line.deadlineAt}` partial (line.status ∈ held, pending_reconciliation) for the hourly deadline jobs | The embedded `line` is the per-message reservation line (BILLING_DESIGN §4) |

### 3.6 Billing (all T except plans and pricing)

| Collection | Class | Key fields | Indexes | Notes |
|---|---|---|---|---|
| `plans` | G | code, version, pricePaise, period, quotas {users, contacts, numbers, storageBytes}, features, status | U `{code, version}` | Versioned (BILL-001) |
| `subscriptions` | T | organizationId, planId, status (SM-004), currentPeriodStart/End, graceEndsAt, cancelAtPeriodEnd, provider refs, version | U `{organizationId}` partial status ∈ {pending_payment, active, past_due, suspended} (one live subscription per org) | |
| `wallets` | T | organizationId, currency `INR`, availablePaise, reservedPaise, holds {refundPendingPaise, disputePaise}, outstandingPaise, ledgerSeq (Int64, last entry sequence), lowBalanceState, settlementLeaseUntil, version | U `{organizationId}` | Hot document and serialization point; only the billing module writes it (BILLING_DESIGN §1) |
| `wallet_checkpoints` | T | organizationId, walletId, seq, sums per bucket, totalSum, at | U `{walletId, seq}` | Incremental reconciliation (BILLING_DESIGN §9) |
| `wallet_ledger` | T | organizationId, walletId, seq (per wallet), type, amountPaise (signed effect on total), deltas {available, reserved, refundPending, dispute, outstanding}, balancesAfter {…}, idempotencyKey, ref {kind, id}, actor {type, id}, reason, createdAt | U `{walletId, seq}`; U `{walletId, idempotencyKey}`; `{organizationId, createdAt: -1}`; `{organizationId, type, createdAt}` | Append-only; no update/delete code path; insert-only DB role where feasible (BR-002) |
| `reservations` | T | organizationId, walletId, kind (campaign, single), ref {campaignId or messageId}, totalPaise, heldPaise (includes pending_reconciliation), settledLinePaise, releasedPaise, returnedPaise (informational), pendingReconciliationPaise (informational subset of held), lineCount, openLineCount, status (active, closed), idempotencyKey; single-send reservations embed `line {…, deadlineAt}` (partial index `{line.deadlineAt}` on open lines) | U `{organizationId, idempotencyKey}`; `{organizationId, status}`; `{status, updatedAt}` | Single-send reservations have exactly one implicit line (stored inline as `line`) |
| `payment_orders` | T | organizationId, purpose (recharge, subscription), clientRequestKey, provider, providerOrderId, creditAmountPaise, taxAmountPaise, totalPaise, currency, status (SM-005), createdBy, expiresAt, sweepAt | U `{provider, providerOrderId}`; U `{organizationId, clientRequestKey}` (FS-44); `{status, sweepAt}` (sweeper) | |
| `payments` | T | organizationId, orderId, provider, providerPaymentId, amountPaise, currency, method (not card data), status, capturedAt, creditedLedgerSeq, refundedPaise | U `{provider, providerPaymentId}`; `{organizationId, orderId}` | Only provider references stored (BILL-027) |
| `refunds` | T | organizationId, paymentId, providerRefundId, amountPaise, status, caseId, requestedBy, approvedBy | U `{provider, providerRefundId}` partial (exists); `{organizationId, status}` | |
| `disputes` | T | organizationId, paymentId, providerDisputeId, amountPaise, status, holdPaise | U `{provider, providerDisputeId}` | |
| `pricing_versions` | G | scope {kind: global, plan, org; refId}, status (draft, verified, retired), effectiveFrom, rates [{category, market, providerCostMicroPaise, sourceCurrency, sourceAmount, fxRate, fxSource, fxDate}], markup {type: fixed, bps; value}, sourceUrl, retrievedAt, verifiedBy, belowCostApproved {by, reason} | `{scope.kind, scope.refId, status, effectiveFrom: -1}` | Immutable once verified (BILL-022); resolution in BILLING_DESIGN §6 |
| `reconciliation_cases` | T or G | organizationId (optional), kind, refs, expected, actual, status, notes[], openedBy (job or user) | `{status, kind, createdAt}`; `{organizationId, status}` | ADMIN-007 |
| `adjustment_requests` | T | organizationId, amountPaise, direction, reason, ticketRef, requestedBy, approvals[], status | `{status}` | Dual approval (U-06) |
| `invoices` (R2) | T | organizationId, number (per FY sequence), type, lines, tax, pdfAssetId, status | U `{financialYear, number}` | NEEDS LEGAL REVIEW |

### 3.7 Media

| Collection | Class | Key fields | Indexes | Notes |
|---|---|---|---|---|
| `upload_intents` | T | organizationId, userId, category, declaredMime, declaredBytes, publicId (server-generated), expiresAt, status | U `{publicId}`; TTL `expiresAt` + 1 d (cleanup only; the orphan job deletes the Cloudinary asset first) | MEDIA-001, MEDIA-011 |
| `media_assets` | T | organizationId, uploadedBy, category, publicId, assetId, resourceType, deliveryType, format, mime, bytes, originalName (sanitized), checksum, status (SM-006), scan {engine, verdict, at}, providerMedia [{provider, numberId, mediaId, expiresAt}], refs {templates[], campaigns[]}, deletedAt | U `{publicId}`; `{organizationId, category, status, createdAt: -1}`; U `{organizationId, providerInboundMediaId}` partial (MEDIA-008 idempotency) | MEDIA-012 |

### 3.8 Platform, ingestion, async work, audit

| Collection | Class | Key fields | Indexes | Notes |
|---|---|---|---|---|
| `webhook_events` | G (tenant resolved later) | scope, source (meta, razorpay, cloudinary), dedupKey, receivedAt, signatureVerified, organizationId (after resolution), contactRefs [phoneHash / bsuidHash] (set by the processor for erasure lookup, §7), payload (raw, encrypted if sensitive), status (received, processed, quarantined, failed), attempts, processedAt | U `{source, dedupKey}` (WA-007); `{status, receivedAt}`; TTL `receivedAt` 30 d (cleanup, D-026) | Payload redacted on erasure (PRIV-006) |
| `outbox_events` | T or G | scope (org, platform), organizationId, contactRef (phoneHash / contactId when the payload has personal data), type, payload (Zod-typed), dedupKey, status (pending, dispatched, done, failed, dead), availableAt, leaseUntil, attempts, lastError, doneAt | U `{dedupKey}`; `{status, availableAt}`; `{contactRef}` partial; TTL on `doneAt` 7 d | MSG-004; source of truth for pending work |
| `job_runs` | G | name, scheduledFor, leaseUntil, status | U `{name, scheduledFor}` | Single-run scheduler lease |
| `audit_logs` | T or G | scope (org, platform), organizationId, actor {type, userId, pseudonym}, action, target {kind, id}, diff (redacted), reason, ip, userAgent, correlationId, at | `{organizationId, at: -1}`; `{scope, action, at}` | Insert-only; 2 years; financial audit = ledger retention |
| `notifications` | T | organizationId, userId, kind, payload (minimal), readAt, channel, deliveryStatus | `{organizationId, userId, readAt, createdAt: -1}`; TTL 180 d | |
| `feature_flags`, `platform_settings`, `provider_limits` | G | key, scope, value, source, retrievedAt | U `{key, scope.kind, scope.refId}` | provider_limits store verified provider facts with source + date |
| `erasure_tombstones` | T | organizationId, phoneHash, bsuidHashes[], contactId, erasedAt, propagation {store: status} | U `{organizationId, contactId}` | Re-applied after any restore (PRIV-006, §7) |
| `audit_digests` | G | scope, organizationId (optional), day, entryCount, hash, prevHash | U `{scope, organizationId, day}` | ADR-012 |
| `break_glass_grants` | G | adminUserId, organizationId, scope (contacts, messages, media), reason, ticketRef, createdAt, expiresAt, revokedAt | `{adminUserId, organizationId, expiresAt}` | LLD §4; audited; owner notified |

### 3.9 Release 2 collections (shape only)

`automations`, `automation_versions` (immutable), `automation_runs` (state, current step, budgets; TTL logs 90 d), `api_keys` (prefix, keyHash, scopes, createdBy, flaggedAt, expiresAt; U `{prefix}`), `idempotency_keys` (U `{organizationId, key}`, TTL 24 h after response stored; API-003), `webhook_endpoints`, `webhook_deliveries`, `otp_challenges` (codeDigest HMAC, expiresAt enforced in code, attempts; TTL 24 h after expiry for cleanup).

## 4. Transaction boundaries

Rule: a MongoDB multi-document transaction is used whenever more than one document must change atomically. Transactions are kept short (< 1 s target on a dedicated tier, ≤ 500 document writes; batch sizes are configuration), retried on `TransientTransactionError` / `UnknownTransactionCommitResult` with bounded exponential backoff (max 5), and never contain external calls.

| # | Operation | Documents in one transaction |
|---|---|---|
| T1 | Register org | organization, membership (owner), wallet (zeros), subscription (pending_payment), audit |
| T2 | Campaign launch / scheduled start | wallet (conditional reserve), reservation, campaign (→ running), ledger RESERVE, audit (recipients are pre-materialized for the launch attempt; BILLING_DESIGN §4) |
| T3 | Single send (inbox, 1:1, test, API) | wallet (conditional reserve), reservation (+ inline line), message (queued), outbox event, ledger RESERVE |
| T4 | Guard exclusion of a recipient | recipient (excluded), recipient line (released), reservation counters, wallet (reserved → available), ledger RELEASE |
| T5 | Settlement batch (per wallet) | ≤ 150 (default, configurable) × (message billing state, line → settled, ledger SETTLE), reservation counters, wallet (single conditional update of final balances) |
| T6 | Recharge credit | payment (captured, credited), order (credited), wallet (+available; first settle outstanding), ledger RECHARGE_CREDIT (+ OUTSTANDING_SETTLED), audit |
| T7 | Refund approval | wallet (available → refundPending, conditional), refund (pending), ledger REFUND_HOLD, audit |
| T8 | Refund processed / failed | refund, wallet, ledger REFUND_DEBIT or REFUND_HOLD_RELEASE |
| T9 | Dispute created / won / lost | dispute, wallet, ledger, subscription (past_due if relevant) |
| T10 | Adjustment | adjustment_request (approved), wallet, ledger ADJUSTMENT_*, audit |
| T11 | Inbound message | message, conversation (upsert), contact (upsert / lastInboundAt), consent + suppression (if opt-out keyword), outbox (realtime + automation) |
| T12 | Number connect | whatsapp_account, whatsapp_number (unique index decides the race), audit |
| T13 | Contact erasure | contact (redacted), tombstone (with propagation plan), suppression (hash kept), audit; then per-store propagation jobs (§7) |
| T14 | Membership change | membership, sessions revoke markers, audit |

Outbox events are always written inside the transaction that makes the business change (MSG-004).

## 5. Data inventory and classification (PRIV-001)

| Class | Examples | Where | Protection | Retention |
|---|---|---|---|---|
| Personal data of tenant users | name, email, IP, user agent | users, sessions, audit_logs | TLS, access control, log redaction | Account lifetime; audit 2 y |
| Personal data of end customers | phone, name, custom fields, message bodies, media | contacts, messages, conversations, media_assets, Cloudinary | Tenant isolation, authenticated delivery, body redaction at 12 months, erasure propagation | §11 SRS (D-026) |
| Consent evidence | scope, status, source, timestamp | consents, suppressions (hashed) | Append-only, hashed phone after erasure | Retention period [NEEDS LEGAL REVIEW] |
| Credentials and secrets | passwords, TOTP secrets, provider tokens, webhook secrets, API key hashes | users, whatsapp_accounts, api_keys, env/secret store | argon2id; AES-256-GCM app-level encryption with key IDs; keyed hashes | Until rotation/deletion |
| Payment references | order/payment/refund IDs, amounts, method type | payment_orders, payments, refunds | No card/UPI credentials ever (BILL-027) | 8 y (D-026) |
| Financial records | ledger, reservations, pricing versions, invoices | billing collections | Append-only, audited | 8 y (D-026) |
| Operational logs | structured logs, metrics | log sink (TBD Phase 9) | Redaction by design (SEC-008) | 30 d (proposed) |

## 6. Capacity notes (D-011)

- Contacts: 1 M documents × ~1 KB ≈ 1 GB + indexes; fine for a dedicated tier, not for Atlas Free (0.5 GB, verified PROVIDER_FACTS D1).
- Messages: ~36.5 M/year × ~1.5 KB ≈ 55 GB/year before redaction/archival; archival (ADR-011) keeps the hot collection bounded to ~13 months.
- Ledger: one SETTLE entry per billable message (~36.5 M/year) plus reservation/release entries; ~300 B each ≈ 15 GB/year, kept 8 years in a cold tier later (Phase 9 cost estimate).

## 7. Erasure propagation (CRM-013, PRIV-006)

Erasure removes the contact's personal data from `contacts` immediately (T13) and hides the contact everywhere in the UI at once; it then creates the tombstone with a propagation plan, and one idempotent job per store updates `tombstone.propagation[store]`, completing within 24 h [PROVISIONAL] (CRM-013 as clarified by CR-004). The erasure is reported complete only when every store reports `done`; a verification test seeds personal data in every store and asserts none remains after erasure.

| Store | Locator | Action |
|---|---|---|
| `contacts` | contactId | PII fields, custom fields, tags removed; `erasedAt` set (in T13) |
| `consents` | contactId | Keep minimal evidence (scope, status, source, at) with phoneHash only [NEEDS LEGAL REVIEW] |
| `suppressions` | phoneHash | Kept (hash only) so the opt-out survives (CRM-010) |
| `conversations` | contactId | Notes and last-message preview redacted; conversation kept as an empty shell for reporting counts |
| `messages` (+ `messages_archive`) | contactId | `body`, template parameters, `recipient.phoneE164`/`bsuid` redacted; billing fields kept |
| `message_status_events` | messageId (via contact's messages) | Raw payload fields with phone/BSUID removed |
| `parked_status_events` | providerMessageId of the contact's messages | Deleted |
| `campaign_recipients` | contactId | `recipient` identifiers and resolved `variables` redacted; line (money) fields kept |
| `media_assets` + Cloudinary | contact's inbound/outbound message mediaAssetIds | Cloudinary asset deleted (idempotent), record tombstoned |
| `webhook_events` (all statuses, incl. unprocessed, quarantined, failed) | `contactRefs` (phoneHash / bsuidHash), computed **at ingress** right after signature verification for Meta payloads (cheap extraction of `wa_id`/`user_id`), so unprocessed events are findable | Payload redacted (or event deleted if already processed); unprocessed events for the contact are processed with redaction or discarded with an audit note |
| `parked_status_events` (unmatched) | `contactRefs` set at parking time from the payload's recipient fields | Deleted |
| `outbox_events` | `contactRef` | Payload redacted for done/dead events; pending events for the contact cancelled |
| BullMQ jobs + DLQ | Jobs carry only IDs (no personal data in job payloads by design); DLQ entries for the contact's messages removed | Remove |
| `notifications` | contactRef in payload (payloads are minimal by design) | Redacted |
| Redis SSE replay stream | Events carry IDs only; stream capped at 5 min | No action needed (expires) |
| Exports, import error reports | `import_jobs` / export records referencing the org | Files expire (15 min links, 7 d reports); reports regenerated without the contact are not needed because they expire |
| Logs | Redacted by design (SEC-008) | No action |
| `audit_logs.diff` | Diffs store IDs and changed field names, not personal values, by design (redaction at write time); any diff entry with `target.id = contactId` | Remaining personal values redacted |
| Import error reports (7 d) | `import_jobs.errorReportAssetId` of the org whose rows contain the phoneHash (row hashes stored with the report) | Report regenerated without the contact's rows or deleted early |
| Caches / search indexes | Contact and conversation caches keyed by IDs; search uses MongoDB indexes on the redacted documents (no separate search engine in R1) | Cache keys for the contact invalidated |
| `automation_runs` logs (R2) | contactId / conversationId | Inputs/outputs redacted |
| Backups | Tombstones re-applied after any restore (PRIV-006) | Procedure in Phase 9 runbook |

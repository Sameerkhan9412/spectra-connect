# Spectra Connect — Sequence Diagrams

| Field | Value |
|---|---|
| Version | 0.1 (Phase 2 draft for Gate 2) |
| Date | 02-12-2026 |
| Required by | Master prompt A10.8: onboarding, campaign, inbound webhook, OTP, media, payment |

Notation: `Tx{…}` = one MongoDB transaction. Provider calls are never inside a transaction.

## S1. Onboarding (J1: signup → org → subscription → WhatsApp connect)

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant W as apps/web
  participant DB as MongoDB
  participant E as Email adapter (sink in dev)
  participant RZ as Razorpay (test)
  participant M as WhatsApp adapter (mock / Meta Embedded Signup)
  U->>W: POST signup (email, password)
  W->>DB: insert user (argon2id), auth_token(verify_email)
  W->>E: verification email (neutral response either way)
  U->>W: GET verify?token
  W->>DB: token single-use check → emailVerifiedAt
  U->>W: enroll TOTP MFA (required for owner)
  U->>W: POST organization (name, country, timezone)
  W->>DB: Tx{organization, membership(owner), wallet(0), subscription(pending_payment), audit}
  U->>W: pay subscription
  Note over W,RZ: same verified-capture flow as S6 (ADR-009 decides orders vs Subscriptions API)
  W->>DB: Tx{subscription → active, audit}
  U->>W: connect WhatsApp
  W->>M: Embedded Signup / mock onboarding
  M-->>W: WABA ID, phone number ID, token
  W->>DB: Tx{whatsapp_account(token encrypted), whatsapp_number} (unique index decides races, WA-004)
  W->>M: subscribe app to WABA webhooks [VERIFY], fetch health
  W-->>U: onboarding checklist updated (TEN-011)
```

## S2. Campaign launch, dispatch and settlement (J5)

```mermaid
sequenceDiagram
  autonumber
  actor MK as Marketer
  participant W as apps/web
  participant DB as MongoDB
  participant Q as Redis/BullMQ
  participant R as Campaign runner
  participant P as WhatsApp adapter
  participant I as Webhook ingress
  participant S as Settlement worker
  MK->>W: POST /api/app/campaigns/{id}/launch
  W->>DB: campaign launch lock (launchAttemptId) + outbox campaign.launch
  W-->>MK: 202 launching
  Q->>R: campaign-launch job
  R->>DB: materialize campaign_recipients (batches, outside Tx) + price lines
  R->>DB: Tx{wallet A≥total & O=0 → RESERVE, reservation, campaign→running, outbox campaign.dispatch}
  alt insufficient funds
    R->>DB: launch rejected, lock cleared; UI shows the shortfall (no partial launch)
  end
  DB-->>Q: dispatcher enqueues campaign-run (jobId = outbox id)
  loop per batch of ≤ 50, round-robin across campaigns
    R->>DB: campaign-level blockers (org, subscription, number, template, outstanding, caps) → pause campaign, lines stay held
    R->>DB: claim recipients pending→dispatching (lease ID; none while re-pricing)
    R->>DB: Tx{excluded lines → RELEASE (batched)}
    R->>DB: message queued + dispatch.attemptAt
    R->>P: sendTemplate (rate-limited per number)
    alt accepted
      R->>DB: message submitted + providerMessageId
    else ambiguous
      R->>DB: message unknown, line → pending_reconciliation (72 h)
    else rejected, non-billable
      R->>DB: Tx{message failed, line → RELEASE}
    end
    R->>Q: re-enqueue self at queue tail
  end
  P-->>I: status webhooks (sent/delivered/read; billing only from delivered/read with pricing.billable)
  I->>DB: verify + persist webhook_events, 200
  Q->>DB: status processor: forward-only update; billable → settlementState pending
  Q->>S: settle-wallet (deduped per wallet)
  S->>DB: Tx{≤150 × (message settled, line settled, ledger SETTLE), wallet single update}
  S->>DB: reservation.openLineCount = 0 → campaign financially_closed
```

## S3. Inbound webhook → shared inbox (J7)

```mermaid
sequenceDiagram
  autonumber
  participant META as Meta
  participant I as Webhook ingress (apps/web)
  participant DB as MongoDB
  participant Q as BullMQ
  participant PR as Meta event processor
  participant RS as Redis pub/sub
  participant SSE as SSE endpoint
  actor AG as Support agent (browser)
  META->>I: POST /api/webhooks/meta (raw body, X-Hub-Signature-256 [VERIFY])
  I->>I: HMAC-SHA256(raw body, app secret), constant-time compare
  alt invalid
    I-->>META: 401 (security log only)
  end
  I->>DB: insert webhook_events {source: meta, dedupKey} (duplicate → no-op)
  I-->>META: 200 (p95 ≤ 500 ms)
  DB-->>Q: outbox kick → webhook-meta job
  Q->>PR: process event
  PR->>DB: resolve tenant by phoneNumberId → whatsapp_numbers (unmapped → quarantine + alert)
  PR->>DB: Tx{upsert contact, message(in) unique providerMessageId, conversation (reopen, lastInboundAt, window), opt-out keyword → consents + suppression, outbox realtime}
  opt media message
    PR->>Q: media job: fetch from allow-listed provider host (bounded) → Cloudinary authenticated → scan
  end
  Q->>RS: publish org:{id}:inbox {conversationId, messageId}
  RS->>SSE: fan-out to subscribed, authorized streams
  SSE-->>AG: event → client refetches via authorized API (p95 ≤ 3 s end-to-end)
```

## S4. OTP send and verify (R2, OTP-001…004)

```mermaid
sequenceDiagram
  autonumber
  participant C as Client system (API key)
  participant API as /api/v1 (apps/web)
  participant DB as MongoDB
  participant Q as BullMQ
  participant P as WhatsApp adapter
  C->>API: POST /otp/send {to, templateRef} + Idempotency-Key
  API->>API: key auth → org; scope otp:send; rate + velocity + country allow-list + daily spend cap (OTP-004)
  API->>DB: Tx{otp_challenge(HMAC digest, expiresAt, attempts 0), reservation (authentication price), message queued, outbox send}
  API-->>C: 202 {challengeId, messageId}
  Q->>P: sendTemplate(authentication, code as parameter) (code never logged)
  C->>API: POST /otp/verify {challengeId, code}
  API->>DB: load challenge (tenant-scoped); check expiry in app, attempts < 5, unused
  API->>API: constant-time compare HMAC(code)
  API->>DB: conditional update {attempts, usedAt} (single use, race-safe)
  API-->>C: 200 {verified: true|false} (no enumeration details)
```

## S5. Media upload, validation and delivery (J8)

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant W as apps/web
  participant DB as MongoDB
  participant CL as Cloudinary
  participant Q as BullMQ
  participant SC as Scanner (mock / ClamAV)
  U->>W: POST /api/app/media/upload-intents {category, filename, mime, bytes}
  W->>W: authz, quota, category policy
  W->>DB: upload_intent (server publicId, expires 1 h)
  W-->>U: signed params (type=authenticated, fixed public_id, constraints)
  U->>CL: direct upload with signature
  CL-->>W: notification_url callback (signed [VERIFY]) / or client "done"
  W->>CL: Admin API lookup (authoritative metadata)
  W->>DB: media_asset quarantined
  Q->>DB: validate actual type/format/bytes → rejected (delete) or next
  Q->>SC: stream asset for scan
  alt clean
    Q->>DB: available
  else infected
    Q->>DB: rejected → delete from Cloudinary
  else scanner unavailable
    Q->>DB: stays quarantined, alert after 1 h (never auto-deleted)
  end
  U->>W: GET /api/media/{id}/content
  W->>W: authz (tenant + role), status available
  W->>CL: fetch authenticated asset (server-side)
  W-->>U: stream (or short-lived signed URL if verified, MEDIA-005)
```

## S6. Wallet recharge payment (J6)

```mermaid
sequenceDiagram
  autonumber
  actor B as Billing manager
  participant W as apps/web
  participant DB as MongoDB
  participant RZ as Razorpay (test)
  participant I as Webhook ingress
  participant SW as Sweeper (scheduled)
  B->>W: POST /api/app/billing/recharges {creditAmountPaise, clientRequestKey}
  W->>DB: payment_order created (credit + tax + total fixed server-side)
  W->>RZ: create order (receipt = paymentOrderId)
  W-->>B: order id + public key → Razorpay Checkout
  B->>RZ: pays in Checkout (no card/UPI data reaches us)
  par webhook path
    RZ->>I: payment.captured / order.paid (X-Razorpay-Signature)
    I->>I: HMAC-SHA256(raw body, webhook secret)
    I->>DB: webhook_events (dedup event id), 200
    I->>DB: processor → credit Tx
  and callback hint path
    B->>W: checkout handler {payment_id, order_id, signature}
    W->>W: verify checkout signature (hint only)
    W->>RZ: GET payment (authoritative)
    W->>DB: credit Tx if captured and matching
  and sweeper path
    SW->>RZ: GET order payments for uncredited orders > 15 min
    SW->>DB: credit Tx if captured and matching
  end
  Note over DB: credit Tx = {payment upsert (unique id), order → paid → credited, RECHARGE_CREDIT key recharge:{orderId}, OUTSTANDING_SETTLED if O > 0, audit, outbox notify}. First path wins, others are no-ops.
```

# Spectra Connect — Low-Level Design (LLD)

| Field | Value |
|---|---|
| Version | 0.1 (Phase 2 draft for Gate 2) |
| Date | 02-12-2026 |
| Related | [HLD](HLD.md) · [Data model](DATA_MODEL.md) · [Billing design](BILLING_DESIGN.md) · [API design](API_DESIGN.md) |

Code shapes below are illustrative TypeScript signatures, not implementation.

## 1. Layering inside a module

```
route handler / server action / job handler / SSE handler     (apps/web, apps/worker)
   └─ parse + validate (Zod)  → resolve Actor + TenantContext → authz.assert(...)
       └─ application service (packages/core/<module>/service.ts)
           ├─ domain logic (pure functions, state transitions, billing-math)
           ├─ repositories (packages/core/<module>/repo.ts) → Mongoose models
           ├─ other modules' public services
           └─ outbox.write(event) inside the same transaction
```

Rules: handlers contain no business logic; services never read `req`; repositories never call providers; only `packages/whatsapp|payments|media-storage|email` call external services. Boundary lint (`eslint-plugin-boundaries` or `dependency-cruiser`, decided in Phase 4) enforces: apps → core → (database, adapters, billing-math, validation, shared-types, logger); modules import other modules only via `index.ts`.

## 2. Request context

```ts
type Actor =
  | { kind: 'user'; userId: Id; sessionId: Id; mfaVerified: boolean; reauthAt?: Date }
  | { kind: 'platform_admin'; userId: Id; sessionId: Id; reauthAt?: Date }
  | { kind: 'api_key'; keyId: Id; scopes: Scope[] }                 // R2
  | { kind: 'system'; job: string };                                // workers, schedulers

type TenantContext = { organizationId: Id; role: Role; membershipId: Id } // never built from client input
```

`resolveTenant(session)` reads `session.activeOrganizationId`, loads the **active** membership and the organization status, and caches nothing across requests. Any `organizationId` in a body or query is ignored or must equal the context, otherwise 404 (TEN-002). Jobs carry `organizationId` in their payload, and the handler re-loads the organization and checks its status before acting.

## 3. Tenant isolation enforcement (TEN-007)

1. **Explicit parameter:** every tenant repository method takes `ctx: TenantContext` as its first argument and adds `organizationId` to every filter and insert.
2. **Mongoose plugin (`tenantGuard`):** registered on every tenant-owned model; on `find*`, `count*`, `update*`, `delete*`, `aggregate` (first `$match`) and `bulkWrite` it throws `TenantScopeMissingError` unless the filter contains `organizationId` or the query is explicitly marked `.setOptions({ crossTenant: 'platform-reason' })` (allowed only in platform-admin and system jobs, and logged).
3. **Indexes:** tenant-prefixed (DATA_MODEL), so unscoped queries are also slow and visible in profiling.
4. **Tests:** the SEC-010 suite creates two tenants for every resource and asserts 404 cross-tenant for every route and job type.

## 4. Authorization (SEC-001)

```ts
authz.assert(actor, ctx, action: Action, resource?: ResourceRef): void  // throws Unauthenticated(401) | NotFound(404) | Forbidden(403)
```

- The PERMISSION_MATRIX is encoded once as data (`packages/core/authz/matrix.ts`) with constraint functions for ⚙ cells (e.g. `supportCanViewContact(ctx, contact)`), generated tests iterate every cell (TEST-001).
- Resource-level checks load the object **scoped by tenant first** (so a foreign ID yields 404 before any 403).
- MFA gate: privileged roles without `mfaVerified` get 403 except enrollment/logout (AUTH-004). Re-auth gate: actions in AUTH-010 require `reauthAt ≥ now − 5 min`, otherwise 403 with `code: REAUTH_REQUIRED`.
- Platform admin routes use a separate `adminAuthz` and route group; tenant users get 404 there (ADMIN-001).

## 5. Transactions and retries

```ts
withTxn<T>(fn: (session) => Promise<T>, opts?: { maxRetries?: 5 }): Promise<T>
```
Wraps `session.withTransaction` with read concern `snapshot`, write concern `majority`, bounded retries with jittered backoff on `TransientTransactionError` / `UnknownTransactionCommitResult`, and a duplicate-key translator that converts idempotency-key violations into `AlreadyApplied`.

## 6. State machine helper

```ts
const campaignSM = defineSM<CampaignStatus, CampaignEvent>(table /* SRS SM-001 */);
await transition(model, { _id, organizationId }, campaignSM, from, to, extraSet, session)
// → updateOne({ _id, organizationId, status: from, version }, { $set: { status: to, ...extraSet }, $inc: { version: 1 } })
// matchedCount 0 → reload, if already in `to` treat as idempotent no-op, else InvalidTransition (logged)
```
Tables live in `packages/shared-types/state-machines.ts`; unit tests assert every listed transition passes and every unlisted pair fails (SM-001…SM-009).

## 7. Outbox and queues (MSG-004, NFR-013)

### 7.1 Outbox dispatcher
- Writers insert `outbox_events {type, payload, dedupKey, status: pending, availableAt}` inside business transactions, then (after commit) publish a best-effort Redis "kick".
- Dispatcher loop (in `apps/worker`, one active instance via `job_runs` lease, standby instances wait): claim up to 200 events (`status: pending, availableAt ≤ now` → `dispatched`, `leaseUntil = now + 60 s`), add BullMQ jobs with `jobId = event._id` (BullMQ dedup), mark `dispatched`. Events whose job completes are marked `done` by the worker. Events stuck in `dispatched` past their lease without `done` are re-dispatched (BullMQ dedup + idempotent handlers make this safe).
- Poll interval 1 s when idle; kick wakes it immediately.

### 7.2 Queue catalog

| Queue | Producer | Concurrency (default) | Retries | Idempotency | Notes |
|---|---|---|---|---|---|
| `campaign-run` | outbox, self-reschedule | 8 | 5, exp backoff | recipient state machine | One job = one batch (≤ 50 recipients) of one campaign; re-enqueues itself (fairness §7.3) |
| `send` | outbox (single sends) | 16 | 5 for "not accepted" errors only | message idempotencyKey | Never retries ambiguous outcomes |
| `webhook-meta` | ingress persist | 16 | 8 | webhook_events dedup | Inbound + status processing |
| `webhook-razorpay` | ingress | 4 | 8 | event ID | Payments, refunds, disputes |
| `webhook-cloudinary` | ingress | 4 | 8 | notification key | Upload confirmation |
| `settle-wallet` | status processor | 4 | 5 | `settle:{messageId}` | jobId `settle:{walletId}`, wallet lease |
| `media` | upload confirm, inbound media | 4 | 5 | asset publicId / provider media ID | Validation, scan request, provider upload |
| `scan` | media | 2 | 10 (long backoff) | asset ID | Fail-closed |
| `notify` | outbox | 4 | 8 | notification ID | Email adapter + in-app |
| `realtime` | outbox | 8 | 3 | event ID | Publishes to Redis pub/sub |
| `scheduled` | repeatable jobs | 1 each | — | `job_runs` lease | campaign starter, sweeper, reconciliation, window expiry, retention, archival, renewals, health sync, orphan cleanup |

Failed jobs after the retry budget go to a per-queue DLQ (BullMQ failed set + `dead` outbox status), raise an alert, and can be replayed from the admin UI (ADMIN-008). Queue retention: completed jobs removed after 1 h / 1,000 entries, failed kept 7 days.

### 7.3 Tenant fairness and throughput (NFR-015, WA-011)
- Each `campaign-run` job processes one batch then re-adds itself at the **tail** of the queue, so active campaigns interleave round-robin.
- A per-org active-job counter (Redis, rebuilt from MongoDB on loss) caps one org at `max(1, floor(0.5 × concurrency))` concurrent batches when another org is waiting (NFR-015 default 50%).
- Per-number token bucket in Redis (rate from `whatsapp_numbers.throughputLimitMps`, default 80 mps, PROVIDER_FACTS M10) and a **per-portfolio** rolling 24 h unique-recipient counter (business-initiated sends outside the service window) checked against the portfolio messaging limit (M9). If Redis state is lost, a conservative fallback rate (configurable, default 20% of the limit) applies until the window is rebuilt from MongoDB send records (FS-48).
- Provider 429/throughput errors → the batch re-queues with delay; recipients stay `pending` (FS-12).
- Circuit breaker per provider account: N consecutive 5xx/timeouts (default 20) opens it for 60 s; campaigns using it auto-pause after the retry budget (FS-42).

## 8. Campaign runner (per batch)

```
load campaign (tenant-scoped); if status ≠ running → stop
claim ≤ 50 recipients: state pending → dispatching (conditional, with dispatchLeaseUntil)
for each recipient:
   guards = MSG-008 chain (fresh reads: org, subscription, number, contact, consent+suppression (CRM-011),
            template status, window rules (§4.1), reservation line held, outstanding = 0, live-mode flag)
   if excluded → collect for batched release (T4)
   else:
      create message (queued) with idempotencyKey = recipientId (unique) and billing snapshot from line
      set message.dispatch.attemptAt = now   ← persisted BEFORE the provider call
      rateLimiter.acquire(number)
      result = adapter.sendTemplate(...)
      accepted   → message submitted + providerMessageId; recipient submitted
      notAccepted (definitive, retryable) → clear attemptAt, recipient back to pending with backoff
      rejected (non-retryable) → message failed; if non-billable → release line
      ambiguous (timeout after send, connection reset) → message unknown; line → pending_reconciliation
commit batched releases; update counters ($inc); re-enqueue if pending recipients remain, else complete campaign
```

Recovery (CAM-014, FS-05/50): recipients in `dispatching` with an expired lease are inspected: message without `attemptAt` → back to `pending`; with `attemptAt` and no `providerMessageId` → `unknown`.

## 9. Provider adapter interfaces

```ts
interface WhatsAppProvider {
  sendText(acc, to, body, opts): Promise<SendResult>;
  sendTemplate(acc, to, tpl: TemplateRef, params, media?): Promise<SendResult>;
  sendMedia(acc, to, media: ProviderMediaRef, caption?): Promise<SendResult>;
  uploadMedia(acc, stream, mime, bytes): Promise<{ mediaId: string; expiresAt?: Date }>;
  fetchInboundMedia(acc, mediaId, sink: BoundedSink): Promise<MediaMeta>;   // allow-listed hosts only
  submitTemplate / getTemplate / listTemplates / deleteTemplate(...)
  getNumberHealth(acc, numberId): Promise<NumberHealth>;
  verifyWebhook(rawBody: Buffer, headers): VerifiedOrReject;
  parseWebhook(rawBody: Buffer): NormalizedEvent[];                        // inbound, status, template, account events
  classifyError(err): 'retryable' | 'non_retryable' | 'ambiguous' | 'policy' | 'auth';
}
type SendResult = { kind: 'accepted'; providerMessageId: string } | { kind: 'not_accepted'; retryable: boolean; code: string } | { kind: 'ambiguous'; reason: string };
```
Adapters: `mock` (deterministic, scenario-seeded, WA-002, also exposed as an HTTP mock server for E2E) and `meta-cloud` (Graph API over `fetch`, version pinned in config [VERIFY current version]). Equivalent interfaces: `PaymentsProvider` (createOrder, fetchPayment, fetchOrderPayments, capture, refund, verifyCheckoutSignature, verifyWebhook, parseWebhook), `MediaStorage` (signUpload, getResource, deliveryUrl/stream, delete, setAccessMode, verifyNotification), `Scanner` (scan(stream) → clean | infected | error), `EmailSender` (send(template, to, vars)).

## 10. Webhook ingress (WA-006/007, SEC-011, NFR-004)

```
POST /api/webhooks/{source}
  1. read raw body as bytes with a hard limit (Meta 4 MB since payloads reach 3 MB, Razorpay 1 MB, Cloudinary 1 MB; config)
  2. verify signature on the raw bytes (source-specific adapter); failure → 401, security log only, no persistence (FS-21)
  3. compute dedupKey(s) per source; insert webhook_events (unique {source, dedupKey}); duplicate → 200
  4. 200 OK (target p95 ≤ 500 ms)
  5. outbox kick → processor job loads the event, resolves tenant from stored mappings (never from payload claims), applies effects idempotently
```
Meta sends batched payloads; the ingress stores the whole verified payload once, and the processor fans out per change with per-change dedup keys (inbound message ID; status = message ID + status + timestamp).

## 11. Realtime (ADR-005, INBOX-002, NFR-005)

- `GET /api/realtime` (SSE, Node runtime). On connect: resolve session + tenant, require inbox permission, subscribe to Redis channels `org:{id}:inbox` (and `user:{id}`). Events carry IDs and minimal fields; the client refetches details through authorized APIs.
- Session revalidation every 30 s on the open stream plus an immediate `session.revoked` pub/sub signal, so revoked users are disconnected within 60 s (AUTH-007, FS-28).
- Heartbeat comment every 25 s; client reconnect with `Last-Event-ID` and a short replay buffer (Redis stream per org, capped at 1,000 events, 5 min).

## 12. Media pipeline (MEDIA-*)

1. `POST /api/media/upload-intents {category, filename, mime, bytes}` → authz + quota + category policy → `upload_intents` with server-generated `publicId` (`{env}/{orgId}/{category}/{ulid}`) → signed params (timestamp, public_id, type=authenticated, resource_type, allowed formats, max size where supported [VERIFY], notification_url).
2. Browser uploads directly to Cloudinary.
3. Confirmation: signed notification (verified) **or** client "done" call, both followed by an Admin API lookup of the asset; never trust browser metadata (MEDIA-002) → `media_assets (quarantined)`.
4. `media` job validates actual format/bytes/resource type against policy → `rejected` (delete) or → scan (`scan` job streams the asset from Cloudinary to the scanner) → `available`; scanner unavailable → stays `quarantined`, alert after 1 h, never deleted for timing (MEDIA-011).
5. Delivery: authorized route `GET /api/media/{id}/content` streams from Cloudinary after authz (default). Cloudinary signed URLs do not expire (PROVIDER_FACTS C2), so they are never sent to browsers for confidential assets; `private_download_url` with `expires_at` ≤ 5 min is the alternative for large downloads (MEDIA-005).
6. Outbound to Meta: worker streams the validated asset to `uploadMedia` and caches `providerMedia {mediaId, expiresAt = upload + 30 days − 1 day safety}` (PROVIDER_FACTS M16). Assets must fit Meta's per-type limits (images 5 MB, audio/video 16 MB, documents 100 MB), checked at upload-intent time for categories destined for WhatsApp.
7. Inbound media: webhook media IDs are valid 7 days and media URLs 5 minutes, so the media job downloads immediately (re-querying the URL on expiry) into Cloudinary (MEDIA-008).
8. Size: Cloudinary has no upload size parameter (C1), so the declared size is checked at intent time and the actual size from the Admin API after upload; oversize → rejected and deleted.

## 13. Security building blocks

| Block | Design |
|---|---|
| Password hashing | argon2id (memory 19 MiB, t = 2, p = 1 as starting OWASP baseline; tuned in Phase 4) |
| App-level encryption | AES-256-GCM via Node `crypto`; envelope `{keyId, iv, tag, ciphertext}`; keys from env/secret store with rotation (`keyId` lookup, re-encrypt job) |
| Keyed hashes | HMAC-SHA256 with a dedicated key for phone hashes, API keys, OTP digests, tokens |
| Tokens | 32 random bytes, base64url; only hashes stored |
| CSRF | Server actions rely on Next.js origin checks; route handlers for cookie-authenticated mutations require same-origin `Origin`/`Sec-Fetch-Site` check + SameSite=Lax cookies; tested (AUTH-008) |
| Headers | Middleware sets CSP with nonce, HSTS (prod), frame-ancestors none, etc. (SEC-003) |
| Rate limits | Redis sliding windows keyed by IP/account/org (SEC-004); login limits fail-closed to a stricter in-memory limit if Redis is down |
| Logging | Pino with redaction paths (phone → masked, bodies dropped, tokens/signatures removed) and a test that asserts redaction (SEC-008) |

## 14. Configuration and live-mode guard (PLAT-003/004, BR-024)

`packages/config` defines one Zod schema per app. Provider modes: `WHATSAPP_PROVIDER=mock|meta-cloud`, `PAYMENTS_PROVIDER=mock|razorpay-test|razorpay-live`, `SCANNER=mock|clamav`, `EMAIL=sink|provider`. `LIVE_SENDING_ENABLED` and `LIVE_PAYMENTS_ENABLED` default false; `razorpay-live` and real sends refuse to start unless the matching flag is true **and** `NODE_ENV=production`. Startup fails fast on invalid config.

## 15. Graceful shutdown (NFR-014)

On SIGTERM: stop accepting new BullMQ jobs (`worker.close()` with 30 s timeout), finish in-flight jobs or park them (campaign batches release their recipient leases), flush logs, close Mongo/Redis. Web: stop accepting connections, close SSE streams with a retry hint.

## 16. Test architecture

| Level | Tooling | Infrastructure |
|---|---|---|
| Unit / property | Vitest + fast-check | none |
| Integration | Vitest | `mongodb-memory-server` **replica set** (transactions), Redis (CI service container; dev: cloud Redis test DB or in-memory mock for non-queue tests), mock adapters |
| Concurrency / fault injection | Vitest with parallel workers and kill points | same |
| E2E | Playwright | Next.js + worker + mock provider HTTP server + mock payments |
| Security | SEC-010 generated suite, header tests, dependency audit | CI |
| Performance | k6 or Artillery (Phase 8, environment approved separately) | not free tier (R9) |

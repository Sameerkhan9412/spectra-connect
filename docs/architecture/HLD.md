# Spectra Connect — High-Level Design (HLD)

> **Amended 04-12-2026 (D-074, ADR-015): no Redis in any environment.** The MongoDB outbox is the job queue, shared rate limits and stream caps are MongoDB documents with TTL expiry, and SSE streams poll MongoDB. Redis mentions below are historical and kept for traceability; the environment table reflects the change.

| Field | Value |
|---|---|
| Version | 0.1 (Phase 2 draft for Gate 2) |
| Date | 02-12-2026 |
| Inputs | SRS 1.0 (Gate 1), PRD 1.0, PERMISSION_MATRIX 1.0, D-001…D-027 |
| Related | [LLD](LLD.md) · [Data model](DATA_MODEL.md) · [Billing design](BILLING_DESIGN.md) · [Sequences](SEQUENCES.md) · [Threat model](THREAT_MODEL.md) · [API design](API_DESIGN.md) · [ADRs](adr/) · [Provider facts](PROVIDER_FACTS.md) |

## 1. Architectural drivers

| Driver | Source | Consequence for the design |
|---|---|---|
| Money must never be created, lost or double-counted | BILL-010…029, BR-001…029 | MongoDB is the single financial source of truth; every money change is one transaction with a ledger entry and idempotency key; Redis never holds money state |
| Tenant isolation | TEN-002, TEN-007, SEC-001, SEC-010 | Tenant context resolved server-side only; tenant-scoped repositories enforced by a model plugin; tenant-prefixed indexes |
| Provider independence | D-004, WA-001, WA-014 | All WhatsApp, payment, media, email and scanner calls go through adapter interfaces; mock adapters are the default in dev/test |
| Reliable async work with honest outcomes | MSG-004/005, NFR-013/014 | Transactional outbox in MongoDB, BullMQ as the delivery mechanism, `unknown` state and reconciliation instead of blind retries |
| Free-tier development | D-012, NFR-020 | Atlas M0 + cloud Redis free tier + Cloudinary free + Razorpay test + mock WhatsApp; no Docker needed for dev |
| One-person team, large R1 | R4 | Modular monolith with one web app and one worker app; no microservices |
| Scale targets | D-011, NFR-002…007, NFR-015, NFR-022 | Stateless horizontally scalable processes; per-wallet batched settlement; per-number rate limits; tenant-fair dispatch |

## 2. System context

```mermaid
flowchart LR
  subgraph Users
    TU[Tenant users<br/>browser]
    SA[Platform super admins<br/>browser]
    DEV[Developers<br/>REST API, R2]
  end
  EC[End customers<br/>WhatsApp app]
  SC[(Spectra Connect)]
  META[Meta WhatsApp<br/>Cloud API]
  RZP[Razorpay]
  CLD[Cloudinary]
  EMAIL[Email provider]
  TU --> SC
  SA --> SC
  DEV --> SC
  EC <--> META
  SC <-->|send API / webhooks| META
  SC <-->|orders, checkout, webhooks| RZP
  SC <-->|signed upload, delivery, notifications| CLD
  SC -->|account email| EMAIL
```

## 3. Container view

```mermaid
flowchart TB
  subgraph Clients
    B[Browser: Next.js UI]
    API[API clients R2]
  end
  subgraph web["apps/web (Next.js, Node runtime)"]
    UI[Pages / React Server Components]
    BFF[Route handlers + server actions<br/>/app/api/*]
    PUB[Public API /api/v1 R2]
    ING[Webhook ingress<br/>/api/webhooks/meta, razorpay, cloudinary]
    SSE[Realtime SSE stream<br/>/api/realtime]
  end
  subgraph worker["apps/worker (Node, BullMQ)"]
    DISP[Outbox dispatcher]
    CAMP[Campaign runner]
    SEND[Send worker]
    EVT[Webhook event processors]
    SETL[Settlement worker]
    MEDIA[Media pipeline + scanner client]
    SCHED[Schedulers: campaigns, sweeper,<br/>reconciliation, retention, renewals]
    NOTIF[Notification worker]
  end
  SCAN[Scanner service<br/>ClamAV container, prod/staging]
  MDB[(MongoDB replica set<br/>Atlas)]
  RDS[(Superseded: Redis<br/>none since D-074, see ADR-015)]
  B --> UI & BFF & SSE
  API --> PUB
  ING --> MDB
  BFF --> MDB
  PUB --> MDB
  BFF -. enqueue hint .-> RDS
  DISP --> MDB
  DISP --> RDS
  worker --> MDB
  worker --> RDS
  SSE <-- pub/sub --> RDS
  MEDIA --> SCAN
  worker -->|adapters| EXT[Meta / Razorpay / Cloudinary / Email]
  BFF -->|adapters: signed upload params, order create| EXT
```

**Decisions** (see ADRs):
- Two deployables: `apps/web` and `apps/worker` (ADR-001). No separate realtime app; realtime uses Server-Sent Events from `apps/web` with Redis pub/sub fan-out (ADR-005).
- Webhook ingress lives in `apps/web` but is a separate route group with its own body limits, rate limits and no session middleware. In production it can be scaled as a separate replica pool of the same image routed by path (no code change).
- The scanner (ClamAV) runs as an isolated container in staging/production; dev and CI use a deterministic mock scanner (ADR-008).

## 4. Module (domain) view

The modular monolith lives in `packages/core`, one folder per bounded module. Each module exposes a public `index.ts` (services, DTO types, events) and keeps repositories and models internal. Lint rules enforce the boundaries (NFR-021).

| Module | Owns collections | Main responsibilities | Key requirements |
|---|---|---|---|
| identity | users, sessions, mfa, auth_tokens | Registration, login, MFA, sessions, re-auth | AUTH-* |
| tenancy | organizations, memberships, invitations | Orgs, roles, invitations, suspension, settings, quotas | TEN-* |
| authz | (none; reads memberships) | Central policy: role × resource × action × tenant | SEC-001, SEC-010 |
| whatsapp | whatsapp_accounts, whatsapp_numbers | Onboarding, number mapping, health, adapter registry | WA-* |
| contacts | contacts, contact_groups, segments, custom_fields, consents, suppressions, import_jobs | CRM, consent, opt-out, import/export, erasure | CRM-*, PRIV-006 |
| templates | templates | Authoring, submission, sync | TPL-* |
| messaging | messages, conversations, outbox_events | Guard chain, sending, status state machine, window | MSG-*, BR-028 |
| campaigns | campaigns, campaign_recipients | Drafts, approval, snapshot, dispatch orchestration | CAM-* |
| inbox | conversations (shared with messaging), notes, quick_replies | Inbox views, assignment, notes | INBOX-* |
| billing | plans, subscriptions, wallets, wallet_ledger, reservations, payment_orders, payments, refunds, disputes, pricing_versions, reconciliation_cases | Subscription, wallet, ledger, pricing, payments, reconciliation | BILL-*, INV-* |
| media | media_assets, upload_intents | Signed uploads, validation, scanning, delivery, provider media | MEDIA-* |
| reporting | (read models over messages, ledger) | Dashboards, exports | REPORT-* |
| platform-admin | platform_settings, feature_flags | Admin area, flags, plans, break-glass | ADMIN-*, PLAT-* |
| audit | audit_logs | Append-only audit | AUDIT-* |
| notifications | notifications | Email and in-app notifications | NOTIF-* |
| ingestion | webhook_events | Verify, persist, dedup, route provider events | WA-006/007, SEC-011 |
| automation (R2) | automations, automation_versions, automation_runs | Flow engine | AUTO-* |
| developer (R2) | api_keys, idempotency_keys, webhook_endpoints, webhook_deliveries, otp_challenges | Public API, OTP, outbound webhooks | API-*, OTP-*, HOOK-* |

**Dependency rule:** modules call each other only through public services or domain events (persisted in the outbox). The billing module is the only writer of wallet and ledger collections; messaging asks billing to reserve, settle or release.

## 5. Repository layout (pnpm + Turborepo, ADR-002)

```
apps/
  web/            Next.js App Router: UI, route handlers, webhook ingress, SSE, public API (R2)
  worker/         BullMQ workers and schedulers (single process, role flags select queues)
packages/
  core/           Domain modules (section 4): services, repositories, models, policies
  database/       Mongoose connection, transaction helper, tenant plugin, migrations runner
  auth/           Auth library integration (ADR-004), session helpers, re-auth
  whatsapp/       Provider adapter interface + mock + meta-cloud adapters
  payments/       Razorpay adapter + mock
  media-storage/  Cloudinary adapter + mock; scanner adapter (clamav + mock)
  email/          Email adapter (log sink in dev, provider TBD)
  queue/          BullMQ queue definitions, job schemas, outbox dispatcher helpers
  billing-math/   Pure money/pricing functions (integer paise, bps, rounding), property-tested
  validation/     Shared Zod schemas (API inputs, job payloads, env config)
  shared-types/   Shared TypeScript types and enums (states, error codes)
  logger/         Structured logger with redaction (SEC-008)
  config/         Env schema and loader (PLAT-003)
  ui/             shadcn/ui-based component library
  automation-engine/  (R2) flow interpreter
tooling/          eslint, tsconfig, vitest presets; boundary rules
scripts/          traceability generator, operator commands (super admin creation)
docs/             requirements, architecture, decisions, reviews, testing
```

## 6. Key runtime flows (details in [SEQUENCES.md](SEQUENCES.md))

1. **Request path:** browser → Next.js route handler/server action → session resolution → tenant context (server-side active membership) → Zod validation → authz policy → module service → repository (tenant-scoped) → MongoDB. Side effects that leave the process are written as outbox events in the same transaction.
2. **Outbox dispatch:** the dispatcher polls `outbox_events` (status `pending`, `availableAt ≤ now`) and also reacts to an enqueue hint, claims events with a lease, enqueues BullMQ jobs with `jobId = outboxEventId` (dedup), and marks them `dispatched`. Workers are idempotent per event. Redis loss is recovered from MongoDB (FS-31, FS-48).
3. **Campaign:** launch (202, runs as a job) → snapshot recipients → one transaction reserves the total and sets `running` → campaign runner processes recipient batches fairly across tenants → per-recipient guard chain → send → status webhooks → settlement worker settles per message in batched transactions per wallet → `financially_closed` once all lines close.
4. **Inbound webhook:** verify signature on raw bytes → persist `webhook_events` with dedup key → 200 → processor resolves tenant from the stored number mapping → updates messages/conversations → publishes realtime event via Redis → SSE to authorized agents.
5. **Payments:** server creates the order (amounts fixed server-side) → Razorpay Checkout → credit on the first of verified webhook or server-side fetch showing `captured` → sweeper for stragglers.
6. **Media:** upload intent → signed, constrained direct upload to Cloudinary (authenticated) → server-side confirmation → validation → scan (fail-closed) → available → authorized delivery or server-side upload to Meta.

## 7. Cross-cutting concerns

| Concern | Approach | Reqs |
|---|---|---|
| Authentication | ADR-004 library, DB-backed revocable sessions, TOTP MFA, re-auth window 5 min | AUTH-* |
| Authorization | Central `authz.can(actor, action, resource)` called in every handler, job and SSE subscription; permission matrix encoded as data and tested exhaustively | SEC-001, SEC-010, TEST-001 |
| Tenant isolation | `TenantContext` object passed explicitly; Mongoose plugin rejects queries on tenant-owned models without `organizationId`; jobs carry `organizationId` and re-verify; SSE channels per org + permission | TEN-007 |
| Validation | Zod at every boundary (HTTP, server actions, jobs, webhooks after signature check, env) | SEC-002, PLAT-003 |
| Idempotency | Unique indexes on business idempotency keys (payment IDs, event IDs, settlement keys, outbox IDs, API idempotency keys) | MSG-007, BILL-012/014, API-003 |
| Concurrency control | Conditional atomic updates (`available ≥ x`), MongoDB transactions with bounded retry on `TransientTransactionError`, optimistic `version` fields on state-machine documents | BR-001, FS-32 |
| State machines | One transition table per SM (SM-001…SM-009) in `shared-types`; every status write goes through `transition(from, to)` with a conditional update on the current state | SM-001…SM-009 |
| Observability | Pino JSON logs with redaction, correlation ID per request/job, OpenTelemetry-compatible metrics, health endpoints | NFR-018, SEC-008 |
| Configuration | Zod-validated env per app; provider mode flags; live mode off by default | PLAT-003/004, BR-024 |
| Time | UTC in storage; org timezone for display and scheduling input; server/DB time only | NFR-019, FS-34 |
| Branding | Branding config loaded from platform settings; no literal product name in components | PLAT-001 |

## 8. Deployment view

| Environment | Web / worker | MongoDB | Redis | Media | WhatsApp | Payments | Email |
|---|---|---|---|---|---|---|---|
| Dev (this machine) | `pnpm dev` processes (no Docker) | Atlas M0 (replica set) | None (D-074) | Cloudinary free, dev folder prefix | Mock adapter | Razorpay test mode | Log/file sink |
| CI | GitHub Actions runners | `mongodb-memory-server` replica set (in-memory, per job) | None (D-074) | Mock adapter | Mock | Mock | Sink |
| Staging (later, approval needed) | Docker images on Linux host TBD | Atlas (tier TBD) | None (D-074) | Cloudinary (separate env) | Meta test number (approval) | Razorpay test | Provider test |
| Production (later, PG-1…5) | Docker, ≥ 2 web + ≥ 2 worker replicas, scanner container | Atlas dedicated tier with backups (NFR-011) | None (D-074) | Cloudinary paid tier + backup | Meta via partner path (PG-1) | Razorpay live (approval) | Provider |

Hosting choice and costs are deferred to Phase 9 (U-17); nothing is provisioned without approval.

## 9. Scalability notes (D-011 targets)

- **Messages:** 100k/day ≈ 1.2/s average; bursts from 10k campaigns are bounded by per-number provider throughput [VERIFY]. Campaign dispatch work is chunked (default batch 50 recipients per job) so many campaigns interleave.
- **Status events:** ≈ 400k/day ≈ 5/s average; ingress persists only, processing is async and batched.
- **Wallet hot spot:** a 10k campaign produces 10k settlements on one wallet document. Settlement is single-flight per wallet and batched (default 150 messages per transaction, configurable) → ~67 transactions per campaign (NFR-022, FS-49).
- **Data volume:** ≈ 36.5 M messages/year. Messages are partitioned logically by `organizationId` + time; bodies redacted after 12 months (D-026); an archival job moves message documents older than the hot window (default 13 months) to an archive collection (ADR-011). Atlas Free's verified 0.5 GB / 100 ops/s limits (PROVIDER_FACTS D1) mean dev uses small synthetic datasets; load tests run on a separately approved environment (R9).

## 10. Release 2 extension points

Public API, OTP and outbound webhooks are added as route groups in `apps/web` (`/api/v1`) and queues in `apps/worker`; the automation engine is a package plus a worker queue. No R1 schema change is needed beyond new collections. A Solution Partner WhatsApp adapter can be added in `packages/whatsapp` (WA-014).

## 11. Requirement coverage

Every R1 module in SRS §3 maps to a module in section 4. NFR coverage: NFR-001 (multi-replica deploy, Phase 9), NFR-002 (indexes in DATA_MODEL), NFR-004 (persist-then-ack ingress), NFR-005 (SSE + pub/sub), NFR-006/007 (queues and batching), NFR-011/012 (backups, Phase 9), NFR-013/014 (outbox, graceful shutdown), NFR-015 (fair scheduler), NFR-016 (stateless processes, archival), NFR-021 (boundary lint), NFR-022 (batched settlement).

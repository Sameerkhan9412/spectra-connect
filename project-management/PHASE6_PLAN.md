# Phase 6 Plan: Integrations

| Field | Value |
|---|---|
| Status | **Draft, awaiting approval** |
| Date | 03-12-2026 |
| Authority | D-052 (Phase 5 closed; Phase 6 planning authorized) |
| Scope source | Master prompt Part B §10 (Phase 6) and the A-section phase summary: "connect sandbox providers, developer APIs and reporting; live integrations require separate authorization" |

## 1. Starting point

Phase 5 delivered every Release 1 module (SRS §3.1–3.13), running against mocks:

| Area | Adapter today | Real adapter in the code | Ever run against the real service |
|---|---|---|---|
| Database | In-memory replica set (tests), no dev database yet | Mongoose (Atlas-ready) | No (no `MONGODB_URI`) |
| Queues and realtime | MongoDB-polling outbox; per-process SSE and rate limits | BullMQ and ioredis are dependencies; fan-out not built | No (no `REDIS_URL`) |
| WhatsApp | Mock provider; Meta webhook parser and signature check | **No Meta Cloud API sending/template/media adapter yet** | No |
| Payments | Mock provider | Razorpay adapter and webhook verifier | No (no test keys) |
| Media storage | Mock (MongoDB) | Cloudinary adapter | No (no account) |
| Malware scan | Mock (EICAR) | ClamAV adapter | No (no Docker on this machine, ADR-008) |
| Email | File/log sink (`apps/worker/src/email-sink.ts`) | None (vendor chosen in Phase 6, ADR-007) | No |

The Release 2 modules are not built: developer API (API-*), OTP (OTP-*), outbound webhooks (HOOK-*) and automation (AUTO-*). The SRS marks them R2, and D-010 approved the two-release strategy.

## 2. Principles (unchanged rules restated)

- Mocks remain the default everywhere. Each real connection is switched on by configuration in the git-ignored `.env.local`, only after you approve it **and** provide the account or keys.
- Development and test accounts only. That means free tiers and test modes: no purchases, no paid add-ons, no production payments.
- **No real WhatsApp message is sent without explicit approval for that specific test session**, and only to numbers you name. `LIVE_SENDING_ENABLED` stays `false` otherwise.
- **No public tunnel** (needed for Meta and Razorpay webhooks) without separate approval.
- Each increment ends the same way as in Phase 5:
  - `pnpm verify`, full E2E and `pnpm audit`;
  - independent security and billing-integrity reviews;
  - fixes with regression tests, then a report and review record;
  - a checkpoint where I stop for your approval.
- Provider behaviour seen in sandbox runs is recorded in `docs/architecture/PROVIDER_FACTS.md`, and [VERIFY] items are closed one by one. A mocked result never counts as provider verification.

## 3. Increments

The first two need nothing from you. The others start when you have supplied what they need, in whatever order the accounts arrive.

### 6a: Notifications and admin follow-ups (offline, no accounts)
- **Email:**
  - A `packages/email` adapter (ADR-007): `sink` and `mock` now, the vendor adapter later in 6f.
  - Templates rendered by our own code.
  - All NOTIF-001 events routed through the outbox with retries and a dead-letter state (FS-46): verification, invitation, reset, MFA change, low balance, payment result, subscription state, campaign completion or failure, owner notices.
  - Retires R29.
- **In-app notification centre (NOTIF-002, Should):** a per-user list with read/unread and links.
- **Owner two-factor reset procedure (AUTH-012):** admin-initiated, with a recorded reason and ticket and an out-of-band identity check (procedure text marked CONFIRM WITH CLIENT). The owner is notified, and everything is audited.
- **Admin carry-overs from 5i:**
  - a screen to create pricing versions (still requires verification before use);
  - expiry of pending adjustments (default 7 days, PLACEHOLDER);
  - streaming CSV export.
- **Email vendor shortlist (ADR-007):** research only, with no account. Amazon SES, Resend, Postmark, Brevo and similar, with verified free tiers, India deliverability and SPF/DKIM/DMARC needs. The result is a recommendation for you.

### 6b: Meta WhatsApp Cloud API adapter (offline build, live test later in 6g)
- **Adapter:** a `meta` provider behind the existing WhatsApp interface:
  - sending templates and session messages (including BSUID recipients, M20);
  - template sync and creation;
  - phone-number status and quality;
  - media upload and download (5-minute URLs, M16; host allow-list and size limits).
- **Error-class mapping:** retryable, permanent, 130429 throttle, and so on.
- **Tests:** contract tests run against request and response fixtures built from Meta's documentation. Fixtures are marked [VERIFY] until 6g confirms them.
- **Live-mode guard:** the adapter refuses to start unless `WHATSAPP_PROVIDER=meta`, `LIVE_SENDING_ENABLED=true` and an allow-list of recipient numbers are all set. The allow-list check is new, for the sandbox phase.

### 6c: Cloud database and Redis (needs `MONGODB_URI`, `REDIS_URL`)

> **Re-scoped 04-12-2026 (D-074, ADR-015): no Redis.** 6c verifies MongoDB Atlas only; the outbox is the job queue, and shared limits and realtime use MongoDB. The Upstash items below are cancelled and kept for the record.
- **Atlas Free:**
  - run the integration suite and a smoke test against Atlas;
  - prove transactions and change streams there (D3/D4);
  - create indexes with a script;
  - keep within the free cluster's limits (0.5 GB, 100 operations per second, D1).
- **Upstash Redis:**
  - BullMQ fan-out for the outbox (D-047/D-049);
  - Redis pub/sub for realtime (ADR-005);
  - shared rate limits, stream caps, upload limits and the atomic media quota counter.
  - Retires R25 and R30.
- **Upstash usage limit:** the free plan allows 500,000 commands a month, and BullMQ polls even when idle (Q3). The worker runs against Upstash only during test sessions, with polling intervals tuned and command use measured.
  - If the free limit looks too small, I stop and report. I don't upgrade.

### 6d: Razorpay test mode (needs `rzp_test_` keys)
- **Payment flows:** run the checkout, payment, refund and dispute flows against the Razorpay test API, with test cards and UPI test IDs only.
- **Script allow-list:** allow the checkout script in the content security policy (5e-S09).
- **Webhooks:**
  - *Without a tunnel:* confirm payment status by fetching the order and payment from Razorpay. This is the reconciliation path that already exists.
  - *With a tunnel (only if approved, P6-3):* test real webhook delivery, retries and signature checks (P3).
- Closes R27 items as they are verified.

### 6e: Cloudinary (needs a free Cloudinary account)
- **Upload and delivery:** signed, insert-only uploads (`overwrite=false`) in a development folder prefix, and private delivery through time-limited download URLs (C1/C2).
- **Notifications:** check Cloudinary's notification signatures if webhooks are used. That would need the tunnel.
- **Test files:** synthetic only, and the mock scanner stays in place (P6-5).
- Closes the Cloudinary part of R32.

### 6f: Email provider (needs your vendor choice, an account and a domain you own)
- **Vendor adapter:** built behind the 6a interface.
- **Domain authentication:** SPF, DKIM and DMARC on your domain (CONFIRM WITH CLIENT).
- **Test sends:** only to addresses you name. Account emails only, never marketing email (NOTIF-001).

### 6g: Live WhatsApp sandbox test (needs Meta setup and per-session approval)
- **Setup:** a Meta developer app with the free test phone number and up to 5 recipient numbers you verify yourself [VERIFY current limits]. The app secret and webhook verify token go in `.env.local`.
- **Test sessions:** each one is approved separately, with the exact templates and recipient numbers listed beforehand. Everything is recorded: requests, status webhooks and the pricing fields seen (M18). Afterwards live sending goes back off.
- **Inbound webhooks:** these need the tunnel (P6-3).
- **Out of scope:**
  - Embedded Signup for customers (M14: App Review, Advanced Access, Tech Provider terms).
  - Partner billing (PG-1).
  - Both remain production blockers for Phase 9 and later.

Real ClamAV scanning is **not** in Phase 6. ADR-008 places it in staging: the Phase 9 container, verified before Gate 6.

## 4. Decisions needed (proposed defaults)

| ID | Question | Proposed default |
|---|---|---|
| P6-1 | Build Release 2 items (developer API, OTP, outbound webhooks, automation) in Phase 6? | **No.** They stay Release 2 (D-010), and Phase 6 covers Release 1 integrations only. |
| P6-2 | Increment order | 6a and 6b first (no accounts). The others follow as credentials arrive: suggested 6c → 6d → 6e → 6f → 6g. |
| P6-3 | Public tunnel for webhooks (Meta, Razorpay, Cloudinary) | **Not now.** Decide when 6d or 6g is reached. The candidate is a free Cloudflare quick tunnel, run project-locally and only during a test session. It needs your separate approval. |
| P6-4 | Live WhatsApp tests | The Meta test number only. You approve each session and the recipient numbers. The adapter also enforces a recipient allow-list. |
| P6-5 | Malware scanning during Cloudinary development tests | Mock scanner, with synthetic test files only. Real ClamAV runs in staging (Phase 9) before Gate 6. Files are never marked clean without a scan result. |
| P6-6 | Pending adjustment expiry | 7 days, then cancelled automatically with an audit entry (PLACEHOLDER). |
| P6-7 | Owner two-factor reset | A platform admin performs it with a reason, a ticket and an out-of-band identity check (procedure CONFIRM WITH CLIENT). Afterwards the owner must set up two-factor again at the next sign-in. |

## 5. What I need from you (only when you want that increment to start)

| For | Item | Cost | Where it goes |
|---|---|---|---|
| 6c | MongoDB Atlas Free cluster connection string (database user with readWrite on one database; IP access list for this machine) | Free tier | `.env.local` `MONGODB_URI` |
| 6c | Upstash Redis free database (TLS `rediss://` URL; eviction off) | Free tier | `.env.local` `REDIS_URL` |
| 6d | Razorpay **test mode** key ID and secret (`rzp_test_…`); webhook secret if the tunnel is approved | Free (test mode) | `.env.local` |
| 6e | Cloudinary free account `CLOUDINARY_URL` | Free tier | `.env.local` |
| 6f | Email vendor choice after the 6a shortlist, an account, and DNS access to a domain you own | Vendor free tier | `.env.local` plus DNS records |
| 6g | Meta developer app, test number ID, WABA ID, temporary or system-user token, app secret, the recipient numbers you verify | Free (test number) | `.env.local` |

Secrets are never committed, logged or sent anywhere except the provider they belong to.

## 6. Risks specific to this phase

- Free-tier limits: Atlas allows 100 operations per second, and Upstash allows 500,000 commands a month. Test runs may hit them. I stop and report rather than upgrade.
- Provider responses may differ from our fixtures (R26, R27, R32). Expect adapter fixes in each live increment.
- Test credentials could leak. They stay only in `.env.local`, with the log redaction already in place. Keys should be rotated after Phase 6.
- Concurrent sessions (R34): keep one Claude session per repository folder.

## 7. Exit criteria for Phase 6

Phase 6 is complete when:
- every integration you provided credentials for has passed its sandbox run, with its results recorded in PROVIDER_FACTS;
- 6a and 6b are complete and reviewed;
- integrations you have not enabled stay mock-only and are listed as NOT EXECUTED.

Phase 7 (QA) starts only with your approval.

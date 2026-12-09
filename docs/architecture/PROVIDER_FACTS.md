# External Provider Facts: Verification Record (SRS §13)

| Field | Value |
|---|---|
| Retrieved | 02-12-2026 (all rows unless stated) |
| Method | Independent research subagent, official documentation only, read-only (no accounts, no sign-ups, no data sent) |
| Status legend | VERIFIED (official source read) · PARTIAL (part confirmed, or confirmed only via an official page's search summary) · NOT VERIFIED (no official source found) |
| Re-verification | Required before Phase 6 (sandbox) and before production (PG-3). Meta changes pricing quarterly (next 01-01-2027) and policies often |

> Facts are stored here and, where the code needs them, as `provider_limits` configuration with source URL and retrieval date (TPL-001, BILL-022). Nothing here is hardcoded in application logic.

## 1. Meta WhatsApp Cloud API

Docs moved to `developers.facebook.com/documentation/business-messaging/whatsapp/...`.

| # | Fact | Finding | Source | Status |
|---|---|---|---|---|
| M1 | Customer service window | 24 h, opened **and reset** by each user message **or call**; free-form ("service") messages only while open; outside it only approved templates; recipients must have opted in | …/whatsapp/messages/send-messages | VERIFIED |
| M2 | Template categories | MARKETING, UTILITY, AUTHENTICATION | …/whatsapp/templates/overview | VERIFIED |
| M3 | Reclassification | Ongoing recategorisation (since 07-2024). Since 09-04-2025 a utility template that qualifies as marketing is **approved as MARKETING** (no longer rejected). Utility→marketing usually with 1 day notice (instant for businesses warned for misuse, 16-04-2025). Authentication misfits are rejected on the 1st of the next month. Webhook `template_category_update` (`previous_category`, `new_category`, `correct_category`). Appeals 60 days | …/whatsapp/templates/template-categorization | VERIFIED |
| M4 | Template statuses | Only APPROVED is sendable; rejected, paused, disabled not sendable; UI also shows In-Review and Appeal Requested. Full API enum not fetched | …/templates/overview | PARTIAL |
| M5 | Template limits | Header text 60 chars; body 1,024; footer 60; ≤ 10 buttons total (quick reply ≤ 10, URL ≤ 2, phone ≤ 1); button text 25; name ≤ 512; 100 creations/h/account; 250 templates (unverified portfolio) up to 6,000 (verified) | …/templates/components; …/templates/overview | VERIFIED |
| M6 | Opt-in | Opt-in may be general (not WhatsApp-specific, since 11-2024); must name the business and clearly state the person opts in; local law applies; per-category opt-in is best practice | …/getting-opt-in; whatsappbusiness.com/policy (updated 23-09-2026) | VERIFIED |
| M7 | Opt-out | Policy: respect all requests, on or off WhatsApp, to stop communications. Users can stop marketing per business; `user_preferences` webhook reports `stop` / `resume` for **marketing** only | policy; …/webhooks/reference/user_preferences | VERIFIED |
| M8 | Utility/authentication after opt-out | No official statement found; the policy wording covers "communications" generally | — | **NOT VERIFIED, NEEDS LEGAL REVIEW.** Our D-024 policy (block marketing + utility; authentication only on request) is the conservative reading |
| M9 | Messaging limits | **Since 07-10-2025 per business portfolio**, shared by all its numbers. Tiers 250 / 2K / 10K / 100K / unlimited (unique users outside the CSW in a rolling 24 h). Read from `whatsapp_business_manager_messaging_limit`; `messaging_limit_tier` deprecated. Quality drops no longer lower the limit | developers.facebook.com/docs/whatsapp/messaging-limits; …/upcoming-messaging-limits-changes | VERIFIED |
| M10 | Throughput | 80 messages/s per number by default; automatic upgrade to 1,000 mps for unlimited portfolios meeting criteria; error **130429** when exceeded; an unpublished pair rate limit exists; numbers shared with the WhatsApp Business app ~20 mps | …/whatsapp/throughput | VERIFIED (20 mps PARTIAL) |
| M11 | Quality rating | `quality_rating` on the phone number (examples GREEN, UNKNOWN, NA); templates GREEN/YELLOW/RED; number `status` must be CONNECTED to send | …/business-phone-numbers/phone-numbers | PARTIAL |
| M12 | Webhook security | `X-Hub-Signature-256: sha256=<hex>` = HMAC-SHA256(raw body, **app secret**); GET handshake `hub.mode`, `hub.challenge`, `hub.verify_token`; valid TLS required; mTLS supported | …/webhooks/create-webhook-endpoint; …/webhooks/overview | VERIFIED |
| M13 | Webhook delivery | Non-200 → retried, decreasing frequency, **up to 7 days**, then dropped; duplicates possible; ≤ 1,000 updates per POST; **payload ≤ 3 MB**; response timeout **not documented** | same | VERIFIED (timeout NOT VERIFIED) |
| M14 | Embedded Signup | Returns `waba_id`, `phone_number_id` and a code exchanged server-to-server for a business token; **v4 required** (v2/v3 deprecated 15-10-2026); App Review + Advanced Access needed; Integration Helper requires Tech Provider terms or Solution Partner | …/embedded-signup/overview | VERIFIED |
| M15 | Partner billing | **Tech Providers have no credit line**: clients add their own payment method and Meta bills them directly. **Solution Partners** (approved Meta Business Partners, lengthy process) can share a credit line, are the "Bill To Party" liable for client spend, and invoice clients. A Tech Provider can work with a Solution Partner (multi-partner solution) so clients use that partner's credit line | …/solution-providers/overview; …/share-and-revoke-credit-lines | VERIFIED |
| M16 | Media | Audio (AAC/AMR/MP3/M4A/OGG-Opus) 16 MB; documents 100 MB; images JPEG/PNG/static WebP 5 MB (≤ 4,096 px); stickers 500 KB animated / 100 KB static; video MP4/3GP (H.264 + AAC) 16 MB. **Uploaded media IDs valid 30 days; webhook media IDs 7 days; media URLs valid 5 minutes**; inbound max 100 MB | …/business-phone-numbers/media | VERIFIED |
| M17 | Pricing model | **Per-message pricing since 01-07-2025**; charged only for **delivered** messages; user-initiated messages free. Categories: marketing, utility, authentication, service (and Meta Business Agent from 01-07-2026). **From 01-10-2026: utility inside the CSW is charged; service messages free only up to 1,000 per number per month.** Free entry points (Click-to-WhatsApp ads) open a free window of up to 7 days. Volume tiers for utility and authentication per portfolio per market, monthly reset. Price changes only at quarter starts; next 01-01-2027 | developers.facebook.com/docs/whatsapp/pricing | VERIFIED |
| M18 | Pricing in status webhooks | `pricing { billable: bool, pricing_model: "PMP", type: "regular" or "free_customer_service", category, subtype: "free_tier" or "paid_exempt" }` | same | VERIFIED |
| M19 | Rate card and currency | Rate cards per currency (CSV/PDF; Jan 2027 as .xlsx); 16 currencies incl. **INR**; India billing localisation from 01-01-2026; **eligible Indian businesses must migrate to INR by 31-12-2026 or delivery stops 01-01-2027**; currency cannot be changed after selection | same | VERIFIED |
| M20 | Business-scoped user IDs (BSUID) | Since 04-2026 webhooks always include `user_id` (BSUID); **`wa_id` is omitted when the user has a username and hides their number**; sending to a BSUID supported since 07-2026 (`recipient`); **authentication templates cannot be sent to a BSUID**; BSUIDs are portfolio-scoped; partners must support them | …/business-scoped-user-ids | PARTIAL (official page via search summary) |
| M21 | Cloud API request/response contracts (6b) | **Send:** `POST /{version}/{phone-number-id}/messages`, Bearer token; body `messaging_product:"whatsapp"`, `recipient_type:"individual"`, `to`, `type`; response `contacts[{input,wa_id}]`, `messages[{id, message_status?}]` (`accepted`, `held_for_quality_assessment`, `paused`). Text body ≤ 4,096; image/document caption ≤ 1,024. **Reply buttons:** ≤ 3, id ≤ 256, title ≤ 20 and unique, body ≤ 1,024, footer ≤ 60. **List:** button ≤ 20, ≤ 10 sections, ≤ 10 rows total, row id ≤ 200, title ≤ 24, description ≤ 72, section title ≤ 24, header ≤ 60, body ≤ 4,096. **Media:** upload `POST /{phone-number-id}/media` (multipart `file`, `type`, `messaging_product`) → `{id}`; `GET /{media-id}` → `url` (expires 5 min), `mime_type`, `sha256`, `file_size`; download the URL with the Bearer token, refetch on 404; `DELETE /{media-id}`. **Templates:** list `GET /{waba-id}/message_templates?fields=…&limit=` with cursor paging; delete by `name` or `hsm_id`+`name` → `{success:true}`; create `POST /{waba-id}/message_templates` with `name`, `language`, `category`, `components` (HEADER/BODY/FOOTER/BUTTONS; examples `header_handle`, `body_text`). **Number:** `GET /{phone-number-id}` fields `display_phone_number`, `verified_name`, `quality_rating`, `code_verification_status`; `status`, `name_status` on request. **Errors:** full error-code table (auth 0/3/10/190/200-299; integrity 368/130497/131031; throttling 4/80007/130429/131048/131056/133016; others) mapped in `packages/whatsapp/src/errors.ts`. Examples use Graph versions v15.0–v27.0. No message-status polling API: webhooks only. | …/documentation/business-messaging/whatsapp/messages/*, …/templates/template-management, …/templates/components, …/business-phone-numbers/phone-numbers, …/business-phone-numbers/media, …/support/error-codes (retrieved 04-12-2026) | VERIFIED from docs. **[VERIFY 6g]:** full template-send `components` example (header/body parameters), Graph version default (v23.0), behaviour after HTTP 5xx on sends, media host set (`lookaside.fbsbx.com`), `sha256` encoding, `biz_opaque_callback_data` maximum length, section-title rule for multi-section lists, BSUID send field |

## 2. Razorpay

| # | Fact | Finding | Source | Status |
|---|---|---|---|---|
| P1 | Orders and capture | Server-side order per payment; integer subunits (paise); auto-capture is the dashboard default and order-level capture settings override it; **uncaptured payments auto-refunded after 3 days** | razorpay.com/docs/payments/payment-gateway/web-integration/standard/integration-steps; …/payments/capture-settings | VERIFIED (exact parameter name not confirmed) |
| P2 | Checkout signature | `HMAC_SHA256(order_id + "|" + razorpay_payment_id, key_secret)` = `razorpay_signature`; use the server-stored order ID | integration-steps | VERIFIED |
| P3 | Webhooks | `X-Razorpay-Signature` = HMAC-SHA256(raw body, **webhook secret**); `x-razorpay-event-id` unique per event for dedup; at-least-once, **order not guaranteed**; must return 2xx **within 5 s**; retried with exponential backoff for 24 h, then the **webhook is disabled** until re-enabled | razorpay.com/docs/webhooks/validate-test; …/webhooks/best-practices | VERIFIED |
| P4 | Subscriptions | Plan → subscription → automatic charges (card, UPI AutoPay, eMandate); events authenticated, activated, charged, pending, halted, cancelled, completed, updated, paused, resumed; test mode supported | razorpay.com/docs/payments/subscriptions; …/webhooks/subscriptions | VERIFIED (UPI AutoPay limits NOT VERIFIED) |
| P5 | Refunds | Captured payments only; `POST /v1/payments/:id/refund`; statuses pending, processed, failed; normal refunds 5–7 working days; not after 6 months; events refund.created, processed, failed, speed_changed | razorpay.com/docs/api/refunds; …/payments/refunds | VERIFIED |
| P6 | Disputes | payment.dispute.created, won, lost, closed, under_review, action_required | razorpay.com/docs/webhooks/disputes | VERIFIED (via official search results) |
| P7 | Order lifecycle | States `created` → `attempted` (first payment attempt) → `paid` (payment captured). **No automatic expiry of standard orders is documented**: an unpaid order stays `created`/`attempted`. Another payment on an `attempted` order is refused only while its payment is `authorized` | razorpay.com/docs/payments/orders (05-12-2026) | VERIFIED (docs); **observed** in test mode 05-12-2026: 3 abandoned orders still `created` after their 30-min app TTL, and an order our app had expired was still payable and was paid |
| P8 | Refund idempotency | Header `X-Refund-Idempotency` (10+ chars `[A-Za-z0-9_-]`) returns the original refund on retry; 409 = request in progress (retry); body accepts `receipt` and `speed` | razorpay.com/docs/api/refunds/create-normal (04-12-2026) | VERIFIED (docs); **observed** 05-12-2026: the refund's `receipt` carried our refund ID |
| P9 | Fetch a refund | `GET /v1/payments/:payment_id/refunds/:refund_id`; status `pending`/`processed`/`failed` | razorpay.com/docs/api/refunds (04-12-2026) | VERIFIED (docs + test mode 05-12-2026: ₹118 refund `processed` within minutes) |
| P10 | Test-mode checkout (2026) | Checkout asks for a mobile number first (a dummy number is accepted in test mode). UPI was offered **as a QR code only, with no UPI-ID field**, so `success@razorpay`/`failure@razorpay` could not be entered. Test card `4100 2800 0000 1007` opens a demo bank page with **Success**/**Failure** buttons | Observed in test mode 05-12-2026 | OBSERVED (not a documented guarantee; may change) |
| P11 | Checkout hosts (CSP) | Checkout ran under our CSP with `frame-src api.razorpay.com checkout.razorpay.com`, `connect-src api.razorpay.com lumberjack.razorpay.com`, `img-src cdn.razorpay.com checkout-static-next.razorpay.com`; no CSP violations logged. Razorpay publishes no official host list | Observed 05-12-2026 (5 checkout sessions) | OBSERVED |
| P12 | API rate limit | Rapid repeated GETs (about 20 in a few seconds) returned HTTP 429 in test mode; the limit itself is not documented | Observed 05-12-2026 | OBSERVED (limit value NOT VERIFIED) |
| P13 | List refunds of a payment | `GET /v1/payments/:id/refunds`; `count` 1–100; **without it only the last 10** are returned; items carry `id`, `amount`, `status`, `receipt`, `notes` | razorpay.com/docs/api/refunds (08-12-2026) | VERIFIED (docs); not exercised in test mode |
| P14 | Refund timelines and states | Normal refunds about 5–7 working days; `pending` state is on by default for merchants onboarded on or after 28-04-2026; normal refunds are not possible for payments older than 6 months | razorpay.com/docs/payments/refunds (08-12-2026) | VERIFIED (docs) |
| P15 | Order lifecycle | `created` → `attempted` → `paid`; no documented expiry; one successful payment per order; a payment authorised after the order is paid is refunded automatically | razorpay.com/docs/payments/orders (08-12-2026) | VERIFIED (docs) |
| P16 | Late authorisation | Razorpay polls the bank for 3 days; uncaptured payments are refunded automatically. The documentation gives 3 days in one place and 5 in another | razorpay.com/docs/payments (08-12-2026) | PARTLY VERIFIED (sources conflict) |

## 3. Cloudinary

| # | Fact | Finding | Source | Status |
|---|---|---|---|---|
| C1 | Signed upload | All params except file, cloud_name, resource_type, api_key are signed (sorted, `k=v&…` + secret, SHA-1 or SHA-256); signature valid 1 h; `allowed_formats` enforced; `type` upload / private / authenticated; **no max-file-size upload parameter**; > 100 MB needs chunked upload | cloudinary.com/documentation/authentication_signatures; …/image_upload_api_reference_upload | VERIFIED (size cap via upload preset NOT VERIFIED) |
| C2 | Authenticated delivery | Signed URLs required, no on-the-fly transformations; **signed delivery URLs have no documented expiry**; expiry only via token-based auth (**Advanced plan+**, via support) or `private_download_url` (default 1 h, `expires_at`, not CDN-cached) | …/control_access_to_media | VERIFIED |
| C3 | Notifications | `X-Cld-Signature` + `X-Cld-Timestamp` = hash(raw body + timestamp + api_secret) with SHA-1/SHA-256; check timestamp freshness; newer EdDSA `X-Cld-Signature_v2` also sent; failed deliveries retried 3 times (3, 6, 9 min) | …/notifications | PARTIAL |
| C4 | Free plan | 25 credits/month (1 credit = 1,000 transformations or 1 GB storage or 1 GB bandwidth), 3 users; **auto-backup included**; token auth not included; free add-on tiers allowed; file size limits not stated | cloudinary.com/pricing | PARTIAL |
| C5 | Malware add-on | Perception Point malware detection (asynchronous; asset pending → approved/rejected); free tier 50 scans/month per console listing | …/perception_point_malware_detection_addon | PARTIAL |
| C6 | Raw files (found in 6e, real free account) | A raw upload has no `format` in the response; the extension is part of the public ID, so the app appends `.ext` to raw public IDs and derives the format from it. **Verified against the real account 09-12-2026** |
| C7 | Image normalisation (6e) | Cloudinary may store a re-encoded image (a 70-byte PNG was reported as 69 bytes in one case); its reported size and bytes are authoritative, never the browser's. Verified |
| C8 | Privacy (6e) | `type=authenticated` objects were not served by unsigned `upload` or `authenticated` delivery URLs (status not 200); a tampered signature, a file outside `allowed_formats` and a replay with `overwrite=false` were refused or ignored. Verified |
| C9 | Audio and video (6e) | Audio uses resource type `video`; a synthetic MP3 and WAV were accepted. A synthetic **MP4 was not tested** (no valid generated sample) |
| E1 | Resend send API (verified 09-12-2026, official docs) | `POST https://api.resend.com/emails`, `Authorization: Bearer re_...`, JSON body with `from`, `to` (string or array, max 50), `subject`, `html`/`text`, optional `reply_to`, `headers`, `tags` (name/value of ASCII letters, digits, `_`, `-`, max 256), attachments (40 MB total). Response `{"id": "..."}`. **Every request needs a `User-Agent`**, otherwise 403 (code 1010). HTTPS only |
| E2 | Idempotency | Header `Idempotency-Key`, 1-256 characters, valid for 24 hours; same key with a different body gives 409 `invalid_idempotent_request`; a request still in progress gives 409 `concurrent_idempotent_requests` (retry) |
| E3 | Errors | 400/422 validation (permanent), 401/403 key or domain problems (operator fixes), 429 `rate_limit_exceeded`, `daily_quota_exceeded` (resets midnight UTC), `monthly_quota_exceeded`, 500/503 retry. 403 also means: testing sender can only send to your own address, or the `from` domain is not verified. Rate-limit header names and retry-after are not documented [VERIFY] |
| E4 | Limits (pricing page, no date shown) | Free plan: **100 emails per day, 3,000 per month**, 3 custom domains, 30-day retention, 1 webhook endpoint; API limit 10 requests per second per team (all plans). Exceeding the plan notifies and offers an upgrade; no automatic upgrade is documented, and this project never upgrades automatically |
| E5 | Domains | Sending requires a verified domain that you own; a subdomain such as `updates.example.com` is recommended; the dashboard's Records tab gives the exact DKIM and SPF records (TXT, MX or CNAME); CNAMEs must not be proxied; verification usually within 15 minutes, up to 72 hours; verifying only a subdomain means `from` must be on it; DMARC is recommended after verification. Record names and values are **not** reproduced here: copy them from the dashboard |
| E6 | Webhooks | Delivery, bounce and complaint events are sent to a public HTTPS endpoint. **Not implemented in 6f**: it needs a public URL (no tunnels yet); delivery status is therefore not tracked beyond the API's accepted response [VERIFY signing details when implemented] |

## 4. MongoDB Atlas (Free cluster, formerly M0)

| # | Fact | Finding | Source | Status |
|---|---|---|---|---|
| D1 | Limits | 0.5 GB storage; 500 connections; **100 ops/s** (throttled); 10 GB in / 10 GB out per rolling 7 days; 3-node replica set; one free cluster per project; ≤ 50 aggregation stages; 32 MB in-memory sort, `allowDiskUse` ignored; 100 DBs / 500 collections; auto-pause after 30 days idle | mongodb.com/docs/atlas/reference/free-shared-limitations | VERIFIED |
| D2 | Backups | Private preview only | same | VERIFIED |
| D3 | Change streams | Supported with a namespace-filter restriction | same | VERIFIED |
| D4 | Transactions | Not stated explicitly; implied by the replica set; lifetime not configurable | same | PARTIAL; to be proven by a Phase 4 smoke test |

## 5. Redis for BullMQ

| # | Fact | Finding | Source | Status |
|---|---|---|---|---|
| Q1 | BullMQ requirements | `maxmemory-policy noeviction` **mandatory**; AOF recommended; `maxRetriesPerRequest: null` for workers; **Redis ≥ 6.2**; Valkey and Dragonfly compatible | docs.bullmq.io/guide/going-to-production | VERIFIED |
| Q2 | Redis Cloud free | 30 MB, **30 connections, 100 ops/s**, 5 GB bandwidth/month; **no TLS, no persistence**; `noeviction` selectable | redis.io/docs/latest/operate/rc/… (essentials plan details, TLS, eviction) | VERIFIED |
| Q3 | Upstash free | 250 MB, **500K commands/month**, 10K commands/s, 10 GB bandwidth; TLS; eviction off by default; connection limit not published; Upstash notes BullMQ polls even when idle and recommends a fixed plan | upstash.com/docs/redis/overall/billing; …/features/eviction; …/integrations/bullmq | VERIFIED (connections NOT VERIFIED) |

## 6. Authentication libraries

| # | Fact | Finding | Source | Status |
|---|---|---|---|---|
| A1 | Auth.js status | "Auth.js is now part of Better Auth" (22-09-2025); maintained for security fixes; **Better Auth recommended for new projects**; Better Auth announced joining Vercel (07-07-2026) | better-auth.com/blog/authjs-joins-better-auth; authjs.dev | VERIFIED |
| A2 | Auth.js credentials | Credentials provider discouraged; no hashing, rate limiting, reset or MFA built in | authjs.dev/getting-started/authentication/credentials | PARTIAL |
| A3 | Better Auth | DB sessions by default (revocation APIs, optional cookie cache); 2FA plugin (TOTP, OTP, backup codes, trusted devices); organization plugin; MongoDB adapter (no migrations, uses transactions on replica sets); built-in rate limiting (memory, DB or secondary storage); latest 1.7 (08-2026) | better-auth.com/docs/plugins/2fa, /plugins/organization, /adapters/mongo, /concepts/rate-limit, /concepts/session-management | VERIFIED |

## 7. Not verifiable here

| Item | Status |
|---|---|
| GST, RBI PPI, DPDP Act 2023, retention periods, invoice rules | Requires qualified legal/tax review (PG-2, PG-4) |
| Meta webhook response timeout | NOT VERIFIED; we keep the 500 ms p95 target |
| Razorpay UPI AutoPay limits | NOT VERIFIED |
| Upstash connection limit | NOT VERIFIED |

## 8. Design impacts (applied in Phase 2, CR-002)

| # | Impact | Where handled |
|---|---|---|
| I1 | Our Meta-resale wallet model needs a Solution Partner credit line (own or via a partner). As a Tech Provider, clients pay Meta directly and we may bill only our own services | **Gate 2 decision G2-1**; B2/PG-1 unchanged; billing modes in BILLING_DESIGN §11 |
| I2 | Per-message pricing, charged on delivery; `pricing.billable` is authoritative; service messages can be billable (beyond 1,000/number/month); utility in the CSW charged | BILL-014, BILL-029 (CR-002); BILLING_DESIGN §5, §11 |
| I3 | Sent-but-never-delivered messages hold reservations; need a delivery-wait deadline | BILL-016 (CR-002), BILLING_DESIGN §5 |
| I4 | BSUID identity: contacts may lack a phone number; authentication templates cannot go to BSUIDs | New CRM-016 (CR-002), DATA_MODEL contacts |
| I5 | Messaging limits are per portfolio; throughput 80 mps per number default | WA-011, WA-009 (CR-002), LLD §7.3 |
| I6 | Utility→marketing reclassification arrives by webhook and changes consent eligibility and price | New TPL-008 (CR-002) |
| I7 | Cloudinary signed URLs do not expire on the free plan → authorized streaming proxy (or `private_download_url`) | MEDIA-005 resolved, LLD §12 |
| I8 | No upload size parameter → size checked after upload via Admin API, oversize rejected and deleted | MEDIA-003 (already), LLD §12 |
| I9 | Meta payloads up to 3 MB; Meta retries up to 7 days; Razorpay needs 2xx within 5 s and disables webhooks after 24 h of failures | LLD §10 body limits; alert on Razorpay webhook failures |
| I10 | Free Redis tiers are unsuitable for BullMQ as a continuously running dev dependency | **Gate 2 decision G2-2**, ADR-006 |
| I11 | Better Auth over Auth.js | ADR-004 |
| I12 | Atlas Free: 100 ops/s, no backups → dev only; integration tests use in-process replica set | ADR-003, HLD §8 |
| I13 | Embedded Signup v4; App Review needed before Phase 6 | WA-003 note; Phase 6 plan |
| I14 | Meta INR billing migration deadline 31-12-2026 affects any real Meta business account the project owner uses | Gate 2 report (informational) |

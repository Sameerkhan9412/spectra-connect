# Meta WhatsApp Cloud API Adapter (Phase 6b)

| Field | Value |
|---|---|
| Code | `packages/whatsapp/src/meta-cloud.ts`, `errors.ts`, `factory.ts`; core `packages/core/src/whatsapp/account-ref.ts` |
| Decisions | D-069 (6b, mocked only), WA-001/WA-005/WA-012 (CR-008) |
| Facts | `PROVIDER_FACTS.md` M21 (retrieved 04-12-2026) |
| Verification | **Mocked HTTP only.** No Meta account, no live request, no tunnel. Live verification is Phase 6g and needs separate approval |

## 1. What it does

`MetaCloudProvider` implements the provider-independent `WhatsAppProvider` interface over `fetch`:

| Method | Graph call |
|---|---|
| `sendText`, `sendTemplate`, `sendMedia`, `sendInteractive` | `POST /{version}/{phone-number-id}/messages` |
| `uploadMedia` | `POST /{version}/{phone-number-id}/media` (multipart) |
| `downloadMedia` | `GET /{version}/{media-id}?phone_number_id=…`, then `GET <url>` on `lookaside.fbsbx.com` |
| `submitTemplate`, `listTemplates`, `deleteTemplate` | `/{version}/{waba-id}/message_templates` (POST, GET with cursor paging, DELETE by `hsm_id` + `name`) |
| `getNumberHealth` | `GET /{version}/{phone-number-id}?fields=…` |

`sendInteractive` is new in the interface (reply buttons up to 3; lists up to 10 rows). The mock provider implements it too.

## 2. Configuration

| Setting | Default | Rule |
|---|---|---|
| `WHATSAPP_PROVIDER` | `mock` | `meta-cloud` only with `LIVE_SENDING_ENABLED=true` (BR-024) |
| `WHATSAPP_GRAPH_API_VERSION` | `v23.0` [VERIFY 6g] | Must look like `vNN.N` |
| `WHATSAPP_RECIPIENT_ALLOWLIST` | empty | Comma-separated `+E.164`, at most 100. **Required outside production** for `meta-cloud`; in production, when set, it still restricts sends |
| `WHATSAPP_HTTP_TIMEOUT_MS` | 15000 | 1000–60000 per request |

The base URL is fixed to `https://graph.facebook.com`; overriding it is allowed only in tests.

## 3. Outcomes and retries (WA-012)

| Situation | Send result | Retried in the adapter? |
|---|---|---|
| 2xx with exactly one message ID | `accepted` | — |
| 2xx without a readable ID | `ambiguous` | No |
| Timeout, dropped connection, redirect | `ambiguous` | No |
| HTTP 5xx (with or without an error body); codes 1, 2, 131000, 131016, 133004 | `ambiguous` (6b-S01/B01) | No |
| HTTP 429; codes 4, 80007, 130429, 131056 | `not_accepted`, retryable | Yes: up to 2 more attempts, exponential backoff with jitter (500 ms base, 8 s cap) |
| Other 4xx with an error body | `not_accepted`, class from `errors.ts` (non_retryable, policy, auth, or retryable without in-adapter retry) | No |
| Local validation, missing token, allowlist block, wrong account provider | `not_accepted` (before any request) | No |

Ambiguous sends are reconciled by the status webhook: every send carries `biz_opaque_callback_data` = our message ID, which `parseMetaWebhook` returns as `callbackData`. Meta has no status-polling API.

**Duplicate-send guard:** in one process, sends with the same phone number ID and callback data share one request, and `accepted` or `ambiguous` results are remembered for 15 minutes (at most 5,000 entries). The durable guard remains core's atomic dispatch claim (`dispatch.attemptAt`).

Management calls (templates, media, health) retry retryable errors. Timeouts and connection failures are retried only for idempotent requests (GET, DELETE); creation and upload timeouts throw `MetaRequestError` with class `ambiguous`.

## 4. Security (WA-005)

- The token is decrypted in memory per call (`providerAccountRef`). It is sent only in the `Authorization` header, to `graph.facebook.com` and the exact media host `lookaside.fbsbx.com`, always over https, with redirects refused. It never appears in URLs, logs or errors (tested).
- IDs placed in URL paths must match strict patterns (digits for WABA and phone number IDs; media IDs that are not dot-only).
- Responses are capped (1 MB JSON; media at the caller's limit, checked on both the declared and the streamed size). Media checksums are verified when Meta provides them; a missing checksum is logged.
- Logs carry the operation, HTTP status, error code, Meta trace ID and attempt. Recipient numbers appear only masked (last 4 digits).
- An account connected with another provider (for example by the mock connect flow) is refused, so its fake credentials never reach Meta.

## 5. Limits validated before sending

Text body 1–4,096; caption ≤ 1,024 (none on audio); filename ≤ 240 (our cap); template name `[a-z0-9_]`, language `xx` or `xx_YY`, at most 20 parameters of ≤ 1,024 characters (our caps); reply buttons and list limits from M21; callback data ≤ 512 (our cap, [VERIFY 6g]). Uploads: images JPEG/PNG ≤ 5 MB, video MP4/3GPP ≤ 16 MB, audio AAC/AMR/MPEG/MP4/OGG ≤ 16 MB, documents (PDF, text, Office) ≤ 100 MB.

## 6. Open items for 6g (live verification, needs approval)

- Template-send `components` example, Graph version default, media host set, `sha256` encoding, callback data maximum, multi-section list titles, BSUID recipients.
- Behaviour after HTTP 5xx on sends (we assume "maybe sent").
- One adapter call can take up to about 3 × timeout under throttling; with large campaign batches this can exceed the 2-minute dispatch lease (6b-B02, R40).

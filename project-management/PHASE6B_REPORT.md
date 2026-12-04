# Phase 6b Completion Report

| Field | Value |
|---|---|
| Increment | 6a follow-up (your 04-12-2026 instructions) and 6b: the official Meta WhatsApp Cloud API adapter |
| Authorized by | D-064…D-069 (`docs/decisions/PHASE6_DECISIONS.md`); requirement changes CR-008 |
| Commits (local only, not pushed) | `e936e98` (6a follow-up), `9c452c4` (6b adapter), then the review-fix and documentation commit |
| Date | 04-12-2026 |
| Status | **Complete. Awaiting approval before 6c** |

## 1. What was built

### 6a follow-up (D-064…D-068)

| Area | What it does |
|---|---|
| **Recovery runbook** | Owner: Platform Security Administrator; another platform administrator reviews. Evidence rules: collect the minimum, keep it encrypted in the ticket system's restricted area, **never in Cloudinary**, and delete it within 30 days of closure (subject to legal requirements). Admins confirm deletion in the console, which audits it and keeps only non-sensitive records. The console counts overdue cases |
| **Recovery limits** | 3 requests per admin per day, 5 unmatched lookups, and 3 requests per person in 30 days. Each limit is configurable within bounds and cannot be turned off. A request above a limit needs a **one-time escalation approved by a second admin**. It is valid for 24 hours, audited, and skips none of the other checks |
| **Price change notice** | Every change to live pricing needs a reason that customers see. It takes effect **at least 7 days** after verification (configurable). Owners, admins and billing managers of each affected organization get an in-app notice, an email and a dashboard announcement showing current and new prices, the effective time, the categories and the reason. Old versions are kept, and nothing is billed retroactively |
| **Scheduled campaigns** | Each schedule stores the cost the user approved. If the cost is higher at start time, the campaign **pauses and asks for approval**, and resuming records that approval |
| **Urgent exception** | A provider-imposed change can take effect sooner only if a different admin verifies it with a reason. Documented in `docs/runbooks/PRICE_CHANGES.md` |
| **Resend and no AWS** | Recorded in the master prompt, ADR-007, technology stack, risks and project state. No AWS dependency was added. The Resend adapter itself is planned for 6f |

### 6b: Meta Cloud API adapter (mocked only)

| Item | Status |
|---|---|
| **Message types** | Text, template (header media and body parameters), media (image, video, audio, document) and interactive (reply buttons, lists). Interactive sends were added to the provider-independent interface and the mock |
| **Media** | Upload (multipart, type and size checks) and download. The token is sent only to Meta's media host. Size is capped, checksums are verified, and an expired URL is fetched again once |
| **Templates and number health** | Submit, list (paged), delete and number health |
| **Access tokens** | Decrypted per call and sent only in the Authorization header. They never appear in URLs, logs or errors (tested). Campaign, inbox and media calls now pass the token |
| **Graph API version** | Configurable (`WHATSAPP_GRAPH_API_VERSION`, default v23.0 [VERIFY 6g]) |
| **Validation and errors** | Documented limits are checked before any request. Error codes come from Meta's full error-code table |
| **Retries, timeouts, duplicates** | Only throttling is retried, with bounded exponential backoff and jitter. Timeouts, dropped connections, server errors and unreadable replies count as **ambiguous** and are never re-sent. Repeated sends of the same message share one request |
| **Webhooks** | Each send carries our message ID as callback data, and status webhooks return it, so ambiguous sends are reconciled. Tested with a documented payload |
| **Recipient allowlist** | `WHATSAPP_RECIPIENT_ALLOWLIST` is **required outside production**. Unlisted numbers are refused before any request |
| **Logging** | Error codes and Meta trace IDs only. Numbers are masked |

Design, settings and open items: `docs/architecture/META_CLOUD_ADAPTER.md`. Verified contracts: `PROVIDER_FACTS.md` M21.

## 2. Test results (actual runs, 04-12-2026)

### Mock verification (done)

No request was sent to Meta or any other external service. Every Meta request and response in the tests is a mock built from the documentation.

| Check | Result |
|---|---|
| `pnpm verify` (format, lint, typecheck, dependency rules, secret scan, all unit and integration tests, build) | **PASS: 318 tests.** core 153, billing-math 47, whatsapp 28, web 21, auth 14, config 11, payments 9, worker 7, email 7, media 7, database 5, shared-types 5, logger 4 |
| Playwright E2E (desktop and 360 px, with axe accessibility checks) | **PASS: 46 passed, 18 skipped** (the skips are journeys that run once, on desktop only). An earlier run failed one test because the new escalation form added a second "Support ticket" field. The test selector was fixed; the app was not at fault |
| `pnpm audit` | **No known vulnerabilities** |
| Traceability | **284 requirements, 59 stories, 0 errors** (new BILL-030) |

**New tests:**
- 20 adapter contract tests (mocked HTTP);
- 1 config test (allowlist and settings);
- 1 account-reference test;
- price-change tests: notice rules, affected organizations, fallbacks and removed rates;
- scheduled-campaign tests: price rise, and approval needed when there is no stored cost;
- the recovery escalation and evidence test.

### Live integration verification (not done)

**Nothing was verified against the live Meta API.** That is Phase 6g and needs your approval. Items to check then:
- the template-send component example;
- the default Graph version;
- what happens after a server error on a send;
- the media host;
- the checksum format;
- the callback-data length limit.

## 3. Independent reviews

Full record: `docs/reviews/PHASE6B_REVIEWS.md`.

- **Security:** 10 findings, none Critical or High.
- **Billing integrity:** 8 findings, none Critical or High.
- **The Medium issue:** both reviewers found the same one. A send that received a server error was retried, so a message could go out (and be billed) twice. **Fixed:** such sends are now ambiguous and reconciled by webhook, never re-sent.
- **Also fixed:**
  - Media token restricted to the exact Meta host.
  - Odd media IDs refused.
  - Test-only base URL enforced.
  - Accounts connected by the mock flow refused by the real adapter.
  - `+` required on recipient numbers.
  - A token that cannot be decrypted no longer crashes a campaign batch.
  - Price notices now cover fallback and removed rates, and one organization's failure no longer stops the rest.
  - The verification race is closed.
  - Pre-existing schedules now need approval.
  - Resuming records the approval.
  - Superseded versions send no notice.
- **Deferred:** 6b-B02 (dispatch lease vs slow responses) goes to 6g, as it needs live latency data. 6b-S04 is partly fixed: a missing checksum is logged, not refused, until 6g.
- **Accepted:** S08 and S09, both Info.

## 4. Risks

- **New:**
  - R38: 6b is verified by mocks only.
  - R39: Resend free-plan limits; no automatic upgrade.
  - R40: dispatch lease vs slow responses.
  - R41: notice delivery depends on the job queue.
- **Reduced:** R26. Error codes are now from the official table, but payload shapes are still not verified live.
- **Still open:** B2 / PG-1 (partner billing eligibility), legal and tax review, and the recovery runbook's legal review.

## 5. Your input needed

1. **Approval of 6b.** Once approved, 6c starts.
2. **For 6g (not now):** test phone numbers for the allowlist, and confirmation that the Graph version should be the latest supported one.
3. **Price-change wording** shown to customers: NEEDS LEGAL REVIEW against your contract terms.

## 6. Next step

Phase 6c, as in the Phase 6 plan. **Not started: waiting for your approval.**

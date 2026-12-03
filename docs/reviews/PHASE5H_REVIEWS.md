# Phase 5h reviews — media

- **Reviewers:** independent `security-reviewer` and `billing-integrity-reviewer` project agents (read-only), 03-12-2026
- **Scope:** commit `bb758b3` (diff against `16de2e2`)
- **Reviewer execution:**
  - Security ran the core media tests (6 passed) and the media package tests (7 passed).
  - Billing integrity ran the media, inbox and campaign tests (27 passed).
  - Neither ran `pnpm verify` or E2E; no Cloudinary, ClamAV or Meta calls were made.
- **Fixes:** commit `912066c`, verified by:
  - `pnpm verify`: 257 tests, including a new regression test in `media.integration.test.ts`.
  - Playwright E2E: 41 passed, 13 skipped by design.
  - `pnpm audit`: clean.

## Security (1 High, 3 Medium, 4 Low, 4 Info)

| ID | Sev | Finding | Resolution | Test |
|---|---|---|---|---|
| 5h-S01 | High | Signed upload fields could be posted again after the scan; the new bytes were served and sent unscanned | Uploads never overwrite (mock insert-only; Cloudinary `overwrite=false` signed [VERIFY]); every read and provider upload checks the scanned SHA-256, a mismatch re-quarantines, re-scans and alerts | Yes |
| 5h-S02 | Medium | The same fields posted to another Cloudinary resource type escaped tracking, quota and deletion | Confirm refuses an asset with copies under other resource types; delete removes all three. Orphan report: **deferred** (needs a listing job) | — |
| 5h-S03 | Medium | Marketers could read customer files from conversations | Conversation files only for roles with inbox access; marketers see the library | Yes |
| 5h-S04 | Low | Quota checks raced; customers' files could fill the quota | Customer-sent files are not counted toward the upload quota; open intents capped at 10 per user (bounds the race). Atomic quota counter: **deferred** | — |
| 5h-S05 | Low | No per-hour upload limit | Lower open-intent cap; per-hour limits arrive with the Redis rate limiter (**deferred**) | — |
| 5h-S06 | Low | Erasure gaps: in-flight ingest, provider copies, names in audit, shared attachments | In-flight ingest drops the file; provider copy IDs cleared; names kept out of audit for conversation files. Deleting the copy at WhatsApp [VERIFY] and per-conversation binding of attachments: **deferred** | — |
| 5h-S07 | Low | Whole files held in memory; unbounded Cloudinary read | Cloudinary download counts bytes while reading. Streaming responses, `Range` and a per-user rate limit: **deferred** | — |
| 5h-S08 | Info | Mock signature fields could be rearranged | Exactly the signed field set, each well-formed | Yes |
| 5h-S09 | Info | Malware name redacted by the logger | Logged as `malwareName`; `apisecret` and `cloudinaryurl` added to redaction | — |
| 5h-S10 | Info | No Meta adapter for media yet | Review when the adapter is built (approval-gated) | — |
| 5h-S11 | Info | Files above clamd's 25 MB stream limit would stay quarantined forever | Scanner limit declared; larger files are rejected with a clear reason. Raise `StreamMaxLength` to 100 MB in the container | — |
| 5h-S12 | Info | 12-month retention and the orphan report are not implemented | **Deferred** (tracked) | — |

## Billing integrity (1 High, 1 Medium, 4 Low, 1 Info, test gaps)

| ID | Sev | Finding | Resolution | Test |
|---|---|---|---|---|
| 5h-B01 | High | A header-media failure escaped the campaign batch: run job dead, rows stuck dispatching, reserved funds held with no deadline | Permanent failure pauses the campaign (`media_unavailable`); transient errors retry 3 times, then pause (`media_upload_failed`); rows return to pending; funds stay reserved until resume or cancel | Yes |
| 5h-B02 | Medium | Lease fence used the time before a slow upload | Fence and deadline use the time after the upload | — |
| 5h-B03 | Low | A pre-claim failure could release a message another run had claimed | Pre-claim failures only fail messages with no attempt marker | — |
| 5h-B04 | Low | Delete checks ran outside the tombstone transaction | Money-safe (the send fails and releases once); **accepted** | — |
| 5h-B05 | Low | A deleted template could be sent without its header | Fails and releases | — |
| 5h-B06 | Low | Cached provider media IDs not dropped when WhatsApp rejects them | **Deferred**: needs the real rejection codes [VERIFY] | — |
| 5h-B07 | Info | Captions on audio | Refused with a clear message [VERIFY] | — |
| Test gaps | — | Upload-failure injection, campaign header media, concurrency | Campaign header-media failure covered; fault injection for single sends and concurrency tests remain open | — |

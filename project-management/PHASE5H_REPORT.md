# Phase 5h checkpoint report — media

**Date:** 03-12-2026 · **Commits:** `bb758b3`, `912066c` (review fixes) · **Status:** awaiting approval · **Approval that started it:** D-050

## Delivered
- **Media package** (`@spectra/media`): storage and scanner contracts.
  - Mock storage that behaves like Cloudinary's signed upload flow (development and test only).
  - A Cloudinary adapter, signed per the verified facts; its endpoints are [VERIFY] and it is not used until you provide an account.
  - A mock scanner (flags the EICAR test file, can simulate outages) and a ClamAV client for staging/production (ADR-008).
  - Content sniffing, so the real file type is checked and never trusted from the name.
- **Upload pipeline** (MEDIA-001…004, 009, 011):
  - The server issues a signed, private upload for a public ID it generates.
  - The browser uploads straight to storage; the server then confirms what actually arrived.
  - Each file is quarantined, its content checked, then scanned for malware, ending as Ready or Rejected.
  - Fail-closed: a scanner outage keeps files quarantined, retries, and alerts after 1 hour; nothing is ever deleted for timing reasons.
  - Abandoned uploads expire after 1 hour.
  - Storage quota per organization (PLACEHOLDER 1 GB).
- **Delivery** (MEDIA-005): files are served only through an authorized route, only once scanned, and only if the bytes still match the scan. Documents always download; responses are sandboxed and never cached.
- **Media library** `/app/media` (MEDIA-006, 010): upload by drag-and-drop or picker with progress, filters, preview, usage ("Used by 1 template") and a storage bar. Delete is blocked while a template uses the file or a send is queued.
- **Inbound media** (MEDIA-008): customer photos and documents are downloaded right away, stored privately, scanned, then shown in the inbox. Infected, expired or unsupported files show a clear note instead.
- **Inbox attachments**: an attachment is uploaded, checked, then sent. It costs the same as a reply.
- **Template header media** (TPL-005):
  - Image, video or document headers are chosen from the library.
  - The file is checked on save, submit, campaign launch and send.
  - It is uploaded to WhatsApp once per number and reused for 29 days.
  - If it can't be prepared, the campaign pauses instead of getting stuck.
- **Erasure:** an erased person's received and sent files are deleted.
- **Permissions:**
  - Support agents attach and see conversation files only.
  - Marketers see the library only, and delete only their own uploads.
  - Owners and admins see and delete everything.

## Verification (executed 03-12-2026)
| Check | Result |
|---|---|
| `pnpm verify` | PASS: 257 tests (core 123, billing-math 47, web 21, auth 12, payments 9, config 9, whatsapp 8, media 7, worker 7, database 5, shared-types 5, logger 4) |
| Core media integration tests | 7 passed. Covered: the full upload → scan → serve flow; wrong content, malware, scanner outage with retry and alert; type, size, quota, role and tenant rules; intent expiry; inbound media (clean, infected, expired, retried webhook) and erasure; attachments charged like replies; header media required, cached and protected; the review regressions |
| Playwright E2E (production build + worker; desktop and 360 px; axe) | 41 passed, 13 skipped by design. New: library upload, preview and malware rejection; an inbox attachment uploaded, checked, sent and delivered; the media page at 360 px |
| `pnpm audit --audit-level high` | No known vulnerabilities |
| Independent security review | Executed: 1 High, 3 Medium, 4 Low, 4 Info |
| Independent billing-integrity review | Executed: 1 High, 1 Medium, 4 Low, 1 Info |
| Review fixes | Both Highs fixed with a regression test; the rest fixed, accepted or deferred with reasons (`docs/reviews/PHASE5H_REVIEWS.md`) |
| Cloudinary, ClamAV, real WhatsApp media, Atlas, CI | NOT EXECUTED (mock storage and scanner; no accounts or containers) |

## Decisions needed (proposed defaults)
1. **What gets scanned.** Proposed: every file, including images; the requirement only demands documents, attachments, audio and video.
2. **Storage quota.** Proposed: 1 GB per organization (PLACEHOLDER) until plans define it. Customer-sent files don't count toward it, but are reported.
3. **Header media formats.** Proposed: JPG/PNG images, MP4/3GP videos and PDF documents. Inbox attachments also allow WebP, audio and Office files.
4. **When header media can't be prepared.** Proposed: the campaign pauses with a reason and the money stays reserved. Resume once the file is fixed, or cancel to release it.
5. **Marketers and conversation files.** Proposed: they see the library only; only roles with inbox access see conversation files.

## Known limits and deferrals
- **Not executed:**
  - Cloudinary needs your account, and its endpoint shapes and overwrite behaviour are [VERIFY].
  - ClamAV needs a container in staging, and its `StreamMaxLength` must be raised to 100 MB.
- **Not implemented (tracked):**
  - The orphaned-file report and 12-month retention of customer attachments.
  - An atomic quota counter and per-hour upload limits (with Redis).
  - Streaming downloads with `Range` support.
- **Meta adapter:** media download/upload has no Meta adapter yet (approval-gated); its host allow-list and limits will be reviewed then.
- **Cached WhatsApp media IDs** are not dropped when WhatsApp rejects them; the rejection codes are [VERIFY].

## Proposed next increment
**5i — Admin and reporting** (D-042, the last Phase 5 increment), still on mocks only. That covers:
- the platform admin console, including the refund cases for payments that never reached the wallet (D-048);
- organization and usage reporting (messages, spend, campaign results);
- the quick-reply management screen;
- the media orphan report.

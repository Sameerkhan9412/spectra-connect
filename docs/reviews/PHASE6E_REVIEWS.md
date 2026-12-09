# Phase 6e reviews (09-12-2026)

Independent read-only security review of the Cloudinary media lifecycle (commit 7965120), scoped to signed uploads, tenant isolation, authenticated delivery, content validation, quota races, quarantine, orphaned objects, MongoDB/Cloudinary consistency, retention and credential handling.

**Result: no Critical or High findings. Three Medium findings, all fixed with regression tests.**

## Mandatory findings

| ID | Sev | Finding | Outcome | Regression test |
|---|---|---|---|---|
| 6e-M1 | Medium | Only 5xx was retryable, so a rate limit or rotated credentials made a quarantined file "unreadable" and deleted a clean customer file | **Fixed.** Only 400/404/410/413/415/422 are permanent; everything else is retried (`retryableStatus`) | media unit test; live suite expects wrong credentials to be retryable |
| 6e-M2 | Medium | A signed upload stays valid for 1 h, so re-posting the same fields after a delete or rejection re-created an unscanned, uncounted object | **Fixed.** Objects of rejected, expired and deleted assets are re-deleted for 75 minutes by the maintenance job | "racing intents cannot exceed the quota; an object re-created after deletion is swept" |
| 6e-M3 | Medium | The quota check was not atomic, so concurrent intents could each pass it | **Fixed.** Every intent is re-counted after it is recorded and withdrawn when over quota (fails closed) | same test (eight racing intents admit at most two) |

## Other changes from the review and the close-out

| Item | Outcome |
|---|---|
| A1 Office files accepted on the zip header alone | **Fixed.** A zip counts as docx/xlsx/pptx only with `[Content_Types].xml` and the `word/`, `xl/` or `ppt/` part; any other zip matches no accepted format (unit test) |
| CSP blocked browser uploads to Cloudinary (found by the real-browser test, not by the review) | **Fixed.** `connect-src` includes `https://api.cloudinary.com` only when `MEDIA_STORAGE=cloudinary`; `img-src` is unchanged because files are read through our own route (unit test) |
| Mock scanner in production | Already refused by configuration (tested); the media service now refuses it too in staging and production (test) |

## Advisory, open (R61)

A2 scanner size limit 25 MB vs documents up to 100 MB (fails closed); A3 whole-object reads per view with no streaming or per-user rate limit; A4 Admin API call volume on the free plan; A5 stored size not compared with the declared size (bounded by the intent cap); A6 no retention sweep or orphan report; A7 staging may use mock storage.

## Checked and sound (review)

Signed upload (server-generated public ID from whitelisted parts, `type=authenticated`, `overwrite=false`, `allowed_formats` bound to the extension, 1 h intent equal to the signature life); every read, write and delete queries by `organizationId` from the server context, never by folder; per-role rules honoured; content served only when available, with a table MIME type, `nosniff`, sandbox CSP and `no-store`; content sniffed from bytes and re-hashed at serve time; scanner errors keep files quarantined; credentials never logged or returned.

## Not checked by the reviewer

Live Cloudinary behaviour (covered by the live suites), ClamAV deployment, and test coverage of the findings (added afterwards).

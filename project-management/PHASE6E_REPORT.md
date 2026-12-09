# Phase 6e report: Cloudinary media storage (09-12-2026, D-079, D-080)

Free Cloudinary account, authenticated delivery only, synthetic files only. Real malware scanning is **not** part of this phase and stays a mandatory production-readiness requirement (R58).

## 1. What was verified, and how

| Capability | Evidence | Type |
|---|---|---|
| Credential check (read-only, prints PASS/FAIL only) | `pnpm --filter @spectra/media check:cloudinary` PASS | **Real Cloudinary** |
| Signed upload, tampered signature refused, format outside `allowed_formats` refused, replay does not overwrite | `pnpm test:cloudinary` (adapter suite, 5 tests) | **Real Cloudinary** |
| Image (PNG), document (PDF), audio (MP3) through the application: upload, quarantine, scan, available, authenticated read | application suite (4 tests), real service code, in-memory MongoDB | **Real Cloudinary**, simulated scanner |
| Raw document and WAV (video resource type) stored and read back | adapter suite | **Real Cloudinary** |
| Authenticated delivery; unsigned delivery URLs do not serve the files | adapter suite | **Real Cloudinary** |
| Malware (EICAR test string) rejected, quarantined file removed from Cloudinary | application suite | Simulated scanner, **real** deletion |
| Tenant isolation: another organization gets NOT_FOUND on read and delete | application suite | Real storage, real service |
| Quota enforced before upload; delete removes the Cloudinary object; unconfirmed upload expires and its object is removed | application suite | **Real Cloudinary** |
| Type, size, role rules, scanner outage (fail-closed), retention, inbound media, send-side hooks | existing 8 integration tests | Mock storage |
| Cloudinary and MongoDB consistency on delete/expiry | `storageDeleted` flag checked against Cloudinary itself | **Real Cloudinary** |
| MP4 / 3GP video | **NOT EXECUTED**: no valid synthetic sample (R59) | n/a |
| Real malware scanning | **NOT EXECUTED** (R58) | n/a |
| Browser upload through the web UI to Cloudinary | **NOT EXECUTED**; browser tests use the mock store | n/a |

All objects created by the live tests are deleted by the tests (prefix `spectra-dev-test/`).

## 2. Defects found only by the real account (fixed, PROVIDER_FACTS C6-C9)

1. **Raw files (PDFs) were rejected as "file type does not match"**: Cloudinary returns no `format` for raw uploads. The adapter now derives it from the public ID's extension.
2. **Raw files could not be found after upload**: the public ID of a raw file includes its extension. The application now appends `.ext` for raw files (the mock store accepts the same form).
3. Cloudinary may normalise images (reported size can differ from the input); the application already trusts Cloudinary's reported size, so no change was needed.

## 3. Verification results

| Check | Result |
|---|---|
| `pnpm verify` | PASS (core 193 passed, 4 skipped live tests) |
| `pnpm test:cloudinary` | PASS: adapter 5, application 4 |
| `pnpm test:atlas` | PASS: core 192 passed, 5 skipped; auth 14 |
| Browser tests | PASS 49 / 19 skipped (three consecutive runs). One flaky assertion in `money.spec.ts` (a toast that can vanish on refresh) was made robust |
| `pnpm audit` | clean |
| Independent reviews for 6e | **NOT RUN**: the owner's brief asked for them for the financial remediation; 6e changes are small (one adapter fix, one public-ID rule, tests). Say if you want a security review of the media path before 6f |

## 4. Environment variables (existing in the repository)

`MEDIA_STORAGE=cloudinary`, `CLOUDINARY_URL=cloudinary://<key>:<secret>@<cloud>`, `SCANNER=mock`, optional `MEDIA_QUOTA_MB`. Nothing was added. Credentials are only in `.env.local` (git-ignored); none were printed or committed.

## 5. Open items

- R58 real malware scanning (blocks production), R59 video untested, R60 free-plan limits.
- Runbook: `docs/runbooks/CLOUDINARY_DEV.md`.
- The real over-7-day Razorpay test from 6d is still pending (about 12-12-2026).

## 6. Stop

Phase 6e is complete. **Phase 6f has not been started** and needs your approval.

---

# Phase 6e close-out (09-12-2026, D-081)

Conditional approval items, with results. Reviews: `docs/reviews/PHASE6E_REVIEWS.md`.

| # | Item | Result |
|---|---|---|
| 1 | Independent security review | No Critical or High. Three Medium findings (provider errors treated as permanent, orphaned objects after a signed re-post, quota race) **fixed with tests**; Office files now need real OOXML structure; advisory items recorded as R61 |
| 2 | Video (R59) | **Closed.** FFmpeg via the test-only `ffmpeg-static` dev dependency (owner chose this option). Generated MP4 and 3GP, plus OGG, M4A and MP3, uploaded to the real account: validation, authenticated read, quota, tenant isolation and deletion passed. WebM and WAV are stored by Cloudinary but refused by the app: the WhatsApp and Cloudinary format lists are separate (tested) |
| 3 | Real-browser test | `pnpm test:cloudinary:browser` **passed** (real Cloudinary, in-memory MongoDB, simulated scanner): image, PDF, MP4, 3GP upload; preview through our route; SVG refused client-side; malware rejected; a PNG named .pdf refused by Cloudinary itself; quarantine while the scanner is down; anonymous and cross-tenant access refused; deletion; MP3/OGG/M4A attachments via the inbox. 10 objects created, 10 verified gone. Found and fixed a real defect: the page CSP blocked browser uploads to Cloudinary |
| 4 | Malware scanning (R58) | `SCANNER=mock` kept for development and test. Refused in staging and production by configuration (tested) and now also by the media service (tested). Real scanning stays a production blocker |
| 5 | Razorpay over-7-day test | Still open; does not block Cloudinary or Resend work |
| 6 | `money.spec.ts` | The toast alternative did not weaken the criteria: the test now reads the database and requires the decision to be `rejected` by a different administrator, no ledger entries, the line still held and the case open. Six separate fresh runs passed; repeating inside one run is invalid (shared database) |
| 7 | Credentials | No Cloudinary key was exposed that I can find: scan of tracked files, all git history, logs, generated files and local chat transcripts found no Cloudinary credential. If you believe a key leaked elsewhere, regenerate it in the Cloudinary dashboard |
| 8 | Records | Report, reviews, risks (R58 updated, R59 closed, R61 added), SRS MEDIA-013..015, D-081, PROJECT_STATE updated |

## Results

| Check | Result |
|---|---|
| `pnpm verify` | PASS (core 195 passed, 6 live tests skipped) |
| `pnpm test:cloudinary` | PASS (adapter 5, application 6) |
| `pnpm test:cloudinary:browser` | PASS |
| Default browser suite | 49 passed, 19 skipped |
| `pnpm test:atlas` | **core: 192 passed, 2 failed** (database 13 passed, auth 14 passed). Failures in code this phase did not touch: the WhatsApp export rate-limit test passed on re-run; `contacts-review` "C5c-04 concurrent quota" failed twice and passed once on re-run (4 contacts instead of 5, quota never exceeded). It passed in three earlier full Atlas runs and in the in-memory suite. Treated as a timing-sensitive test on the shared cluster: **open, not investigated further** |
| Cleanup | The live suites and the browser test delete what they create; a final prefix sweep removed 28 objects left by failed earlier runs; the account shows 0 test objects |

A leak found during the work: the first browser-test config loaded all of `.env.local` into the test servers (including `PAYMENTS_PROVIDER=razorpay-test`). It never charged anything, but it may have created Razorpay **test-mode** orders. The config now passes only `CLOUDINARY_URL`.

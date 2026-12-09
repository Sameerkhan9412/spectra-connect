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

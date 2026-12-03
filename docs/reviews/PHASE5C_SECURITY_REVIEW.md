# Phase 5c security review — contacts, consent, import/export

- **Reviewer:** independent `security-reviewer` project agent (read-only), 03-12-2026
- **Scope:** commit `a696419` (contacts core, consent, import/export, contacts UI, process-wide context store)
- **Reviewer execution:** `pnpm --filter @spectra/core test` passed (42 tests). The reviewer did not run E2E; all other findings came from reading the code.
- **Fixes:** commit `c27bf9b`. Verified by `pnpm verify` (118 unit/integration tests including 5 new regression tests in `contacts-review.integration.test.ts`) and Playwright E2E (27 passed, 3 skipped by design).

| ID | Sev | Finding | Resolution | Regression test |
|---|---|---|---|---|
| C5c-01 | High | Imported contacts could be marked opted-in without consent records if part of a batch failed | Each batch of 100 is one transaction: lock the org, re-check the quota, insert contacts and consent records together | C5c-01 test (250 rows, 3 batches; contacts = records) |
| C5c-02 | Medium | Support agents could opt-in contacts they cannot see; any role could lift an opt-out | Support agents are limited to conversation contacts (none until 5g) and get 404 otherwise; re-opt-in of a suppressed number is owner/admin only | C5c-02/09 test |
| C5c-03 | Medium | Import consent could claim `inbound`/`api` source; date was optional; future dates were accepted | Sources limited to form/manual/import; date required and not in the future; manual needs evidence; `recordedAt` stored separately | C5c-03 test (5 bad declarations) |
| C5c-04 | Medium | Quota race across concurrent imports or creates | The org version is bumped inside each transaction so concurrent writers conflict and retry | C5c-04 test (10 concurrent creates at quota 5; 2 concurrent imports) |
| C5c-05 | Medium | Preview rows kept for 7 days and not purged on erasure | Preview TTL 1 h; rows kept only when within quota; removed on every outcome; erasure pulls the number from pending previews | C5c-05 test |
| C5c-06 | Medium | No export/upload rate limits; export silently truncated | Export 10/org/hour (counted from the audit log); uploads 60/user/hour; exports over 100k are refused (no silent truncation) until async export in 5d | Not tested by execution (limits read from code) |
| C5c-07 | Low | No row/column caps; Next.js 1 MB action body default | 200 columns, 50k rows; headers no longer returned; `serverActions.bodySizeLimit = 11mb` | Column-cap assertion; the body limit is NOT tested with a 10 MB file |
| C5c-08 | Low | Imported tags skipped validation | Tags parsed with `tagSchema`; invalid ones are dropped | — |
| C5c-09 | Low | 403 instead of 404 for invisible contacts; export returned 404 when anonymous | `assertContactAccess` maps constraint failures to 404; export returns 401 when signed out | C5c-02/09 test |
| C5c-10 | Low | Free-text evidence notes kept after erasure | Erasure removes `evidenceNote` (the only update the append-only model allows, gated by an `erasure` option) | C5c-10 assertion |
| C5c-11 | Low | Shared globals could be overwritten in-process | Store and collection registry defined once, non-writable and non-configurable. The observer stays settable (tests need it) | — |
| C5c-12 | Info | Consent records could be deleted | Delete and replace hooks throw | C5c-12 assertion |

**Also found while fixing:** two tenancy tests failed after 10:05 UTC because role grants checked re-auth against the wall clock instead of the service's injected clock. Fixed in `tenancy/service.ts`.

**Not checked:** CSRF/SameSite on the GET export route (the session cookie is SameSite=Lax; the export is a same-origin download). BSUID (CRM-016) is not implemented. A 10 MB upload has not been tested end to end.

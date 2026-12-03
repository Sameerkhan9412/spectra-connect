# Phase 5c checkpoint report — contacts, consent and import

**Date:** 03-12-2026 · **Commits:** `cde008b` (5b review fixes, contacts core work in progress), `a696419` (5c feature), `c27bf9b` (5c review fixes) · **Status:** awaiting approval

## Delivered
- **Contacts (CRM-001/002/014/015):**
  - E.164 normalisation (default country IN) and per-organization uniqueness.
  - Plan quota, enforced under an organization lock.
  - Search by phone/name prefix and tag, with cursor paging.
  - Contact edit with optimistic version.
- **Consent (CRM-005/008/009/010, BR-006/007):**
  - Append-only consent records per scope (marketing, utility, authentication). Records cannot be updated or deleted, except that erasure removes free-text notes.
  - Opt-out sets every scope and adds a hashed suppression, which survives erasure.
  - Re-opt-in of a suppressed number is owner/admin only and needs evidence.
- **Erasure (CRM-013, PRIV-006):** personal fields removed; tombstone; evidence notes removed; pending import previews purged.
- **Groups, segments, custom fields (CRM-006/007):** segments are compiled from validated filters, never from raw operators. Up to 25 typed fields.
- **Import (CRM-003/005):**
  - Upload → automatic column mapping → consent declaration (source, scopes, date, evidence) → preview counts and quota check → commit with skip/update for duplicates.
  - Each batch is transactional.
  - Rows are held for at most 1 hour and removed on every outcome.
  - Caps: 10 MB, 200 columns, 50k rows, 60 uploads per user per hour.
- **Export (CRM-004/012):** CSV with formula-injection neutralisation, audited, `no-store`, 10 per org per hour.
- **Screens:** contacts list with consent filters, contact detail with consent history and opt-in/opt-out/erase, import wizard, organize page (groups, segments, fields).
- **Platform fix:** the request-context store, guard observer and tenant-collection registry are now shared process-wide. Next.js bundles route handlers and server actions separately; before this fix the guard failed closed. The store and registry are non-writable.

## Verification (executed 03-12-2026)
| Check | Result |
|---|---|
| `pnpm verify` (format, lint, typecheck, dep rules, secret scan, build, tests) | PASS — 118 tests: core 47, auth 12, web 20, billing-math 11, config 8, worker 6, database 5, shared-types 5, logger 4 |
| Playwright E2E (desktop + mobile; axe) | 27 passed, 3 skipped by design (desktop-only journeys). Includes the contacts journey: add, consent, opt-out, import with consent, export neutralisation, erasure |
| `pnpm audit --audit-level high` | No known vulnerabilities |
| Independent security review | Executed: 12 findings (1 high, 5 medium, 5 low, 1 info). All fixed, see `docs/reviews/PHASE5C_SECURITY_REVIEW.md` |
| Atlas / Upstash checks | NOT EXECUTED (no credentials provided) |
| CI | NOT EXECUTED (no remote) |

## Known limits and deferrals
- Import and export run synchronously in the request. They move to worker queues in 5d, together with the 15-minute expiring export links from CRM-012. Exports above 100k contacts are refused until then.
- Support agents see no contacts: their visibility depends on conversations, which arrive with the inbox in 5g.
- Default country is IN only. Per-organization country is a later setting.
- What consent evidence to keep after erasure: **NEEDS LEGAL REVIEW** (scope, status, source, time and phone hash are kept now; notes are removed).
- Not tested: a 10 MB upload end to end; CSRF behaviour of the GET export beyond SameSite=Lax.
- 5b review item R10 remains deferred, as recorded at 5b.
- BSUID (CRM-016) is not implemented. It arrives with webhooks in 5d.

## Proposed next increment
**5d — WhatsApp mock adapter, webhooks and templates** (per D-040). It also moves import/export onto BullMQ queues. All provider calls stay on the mock adapter, with no live messages. Proposed defaults: synthetic webhook fixtures; signature verification on every webhook; templates stored per organization with a mock approval lifecycle.

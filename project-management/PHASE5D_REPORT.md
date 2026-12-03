# Phase 5d checkpoint report — WhatsApp mock adapter, webhooks, templates

**Date:** 03-12-2026 · **Commits:** `3ec872a`, `e21a25f`, `bfc243b`, `5ad4f50` (review fixes) · **Status:** awaiting approval · **Approval that started it:** D-046

## Delivered
- **`@spectra/whatsapp` package:**
  - Provider contract (WA-001).
  - Meta webhook signature check and GET handshake (WA-006; M12 verified).
  - Payload parser with per-change dedup keys (WA-007).
  - Error taxonomy (WA-012).
  - Template limits stored as sourced configuration (TPL-001, M5).
  - Deterministic, stateless mock with documented scenarios (WA-002).
  - The `meta-cloud` adapter refuses to start until live sending is approved.
- **WhatsApp connection:**
  - Simulated test number, development only (WA-003).
  - One live mapping per provider number or WABA (WA-004).
  - AES-256-GCM token encryption with rotatable key IDs (WA-005).
  - Health and limits display (WA-009).
  - Disconnect with typed confirmation and server-side re-authentication (WA-010).
- **Webhooks:**
  - Signature checked on the raw bytes before anything else, under a 4 MB limit and a per-IP cap.
  - The payload is stored encrypted, once, and processing is queued in the same transaction.
  - 401 for bad signatures; 503 (provider retries) if storage fails.
- **Processing:**
  - The tenant comes only from stored mappings; unmapped or mismatched changes are quarantined (WA-008).
  - Template review results and provider category changes (TPL-003/008).
  - Number events (WA-009).
  - STOP/START keywords and marketing preferences (CRM-009, D-033), with time and replay protection.
- **Templates:**
  - Editor with a live WhatsApp-style preview and screen-reader text (TPL-001/002).
  - Submit with review status.
  - Edit drafts and rejected templates.
  - Delete (TPL-007).
  - Sync of existing provider templates, read-only (TPL-006).
- **Outbox and worker:**
  - Transactional outbox with leases, heartbeats, backoff and a dead state (MSG-004).
  - Import commit and export run in the worker, as the requester with their current role.
  - Exports are encrypted, downloadable by the requester for 15 minutes, then purged (CRM-012).
  - Erasure propagates to stored webhooks and prepared exports (PRIV-006).
- **Developer setup:** `pnpm dev:secrets` writes a git-ignored root `.env.local` that both the web app and the worker read. The web app no longer invents random secrets per process.

## Verification (executed 03-12-2026)
| Check | Result |
|---|---|
| `pnpm verify` | PASS — 151 tests: core 70, web 21, auth 12, billing-math 11, config 8, whatsapp 8, worker 7, database 5, shared-types 5, logger 4 |
| Playwright E2E (production build + worker; desktop and 360 px; axe) | 30 passed, 4 skipped by design (desktop-only journeys). New: webhook handshake and signature; connect, template approve and reject, STOP by signed webhook, disconnect with re-auth. Contacts journey now uses the queued import and export |
| `pnpm audit --audit-level high` | No known vulnerabilities |
| Independent security review | Executed: 15 findings (3 medium). All addressed; see `docs/reviews/PHASE5D_SECURITY_REVIEW.md` |
| Atlas / Upstash / CI | NOT EXECUTED (no credentials, no remote) |
| Real Meta API or webhooks | NOT EXECUTED by design (mock only, no live messages) |

## Decisions needed (proposed defaults)
1. **Which scopes START restores.** Proposed: marketing and utility (the scopes an opt-out blocks under D-024). CONFIRM WITH CLIENT.
2. **Whether START lifts staff-recorded opt-outs.** Proposed: no; only keyword opt-outs are lifted by START, and an owner or admin records new consent otherwise. CONFIRM WITH CLIENT.
3. **Queue transport.** Proposed: keep the MongoDB-polling outbox until Redis is provisioned, then add BullMQ fan-out for throughput and fairness (needed by 5f campaigns at scale). It needs `REDIS_URL` (Upstash free, D-030).
4. **Development secrets.** Proposed: `pnpm dev:secrets` is the standard setup step (documented in the README).

## Known limits and deferrals
- Inbound message storage (inbox) arrives in 5g, and outbound status handling in 5f. Those webhook changes are counted as `deferred` and kept in the encrypted payload for 30 days.
- BSUID-only identities (CRM-016) arrive in 5g.
- Template media headers (TPL-005) arrive with media in 5h.
- Pausing campaigns on template category changes (TPL-008) and on disconnect arrives in 5f.
- The webhook and template-submit rate limits are per process until Redis exists. The template-submit count is not atomic (low impact).
- Meta field-level webhook shapes, template status enums and error codes beyond 130429 are marked [VERIFY].
- Real-number onboarding (Embedded Signup, WA-003) needs App Review and PG-1.

## Proposed next increment
**5e — Billing** (per D-040): wallet, append-only ledger, pricing versions, reservations and settlement math on the 5d outbox, and Razorpay in test mode with a mock adapter by default. There are no real payments. The independent billing-integrity reviewer runs in addition to the security review.

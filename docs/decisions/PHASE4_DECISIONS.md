# Phase 4 Decisions

| Field | Value |
|---|---|
| Date | 03-12-2026 |
| Decision maker | Project owner (user) |
| Source | User message: "Phase 4 approved with proposed defaults, proceed to Phase 5" |

| ID | Decision |
|---|---|
| D-040 | Phase 4 foundation approved; Phase 5 (core features) authorized. |
| D-041 | Proposed defaults adopted: Phase 5 starts with the ADR-004 Better Auth spike, then follows the dependency order identity/tenancy/authz → contacts/consent → WhatsApp mock → templates → wallet → campaigns → inbox → media → admin/reporting. |
| D-042 | Phase 5 is delivered in increments, each ending at a checkpoint with tests, an independent review and a short report: **5a** security core (auth spike, identity, tenant guard, authorization matrix, organizations/memberships/invitations, audit); **5b** auth + onboarding + team UI; **5c** contacts/consent/import; **5d** WhatsApp mock adapter, webhooks, templates; **5e** billing (wallet, ledger, pricing, payments test mode); **5f** campaigns; **5g** inbox + realtime; **5h** media; **5i** admin + reporting. |
| D-043 | Atlas/Redis checks run when the owner provides `MONGODB_URI` / `REDIS_URL` in `.env.local`; until then tests use the in-memory replica set and mocks. |

| D-044 | 03-12-2026: increment 5a approved with proposed defaults; 5b authorized (carried-over findings F8–F11 first, then auth/onboarding/team UI). |
| D-045 | 03-12-2026: increment 5b approved with proposed defaults (approval given while its independent security review was still running; review findings are handled at the start of 5c); 5c (contacts, consent, import) authorized. |
| D-046 | 03-12-2026: increment 5c approved with proposed defaults (owner replied "continue", then confirmed "Approve 5c, start 5d"); 5d (mock WhatsApp adapter, webhooks, templates, queued import/export) authorized. Mock provider only, no live messages. |
| D-047 | 03-12-2026: increment 5d approved with proposed defaults ("5d approved with proposed defaults, proceed to 5e"): (1) START restores marketing and utility; (2) START lifts only keyword opt-outs, never staff-recorded ones; (3) MongoDB-polling outbox stays until `REDIS_URL` is provisioned, then BullMQ fan-out is added; (4) `pnpm dev:secrets` is the standard development setup step. 5e (billing: wallet, ledger, pricing, payments test mode) authorized. Mock payment provider by default; no real payments. |
| D-048 | 03-12-2026: increment 5e approved with proposed defaults ("5e approved with proposed defaults, proceed to 5f"): (1) GST 18% stays a configurable PLACEHOLDER pending tax review; (2) R1 plan ₹1,999/month GST-exclusive, provisional; contact quota 10,000, user/number quotas PLACEHOLDER; (3) refunds of payments that never reached the wallet stay reconciliation cases handled from the 5i admin console; (4) Razorpay test mode only once the owner adds test keys (a public tunnel needs separate approval). 5f (campaigns) authorized. Mock WhatsApp provider only; no live messages. |
| D-049 | 03-12-2026: increment 5f approved with proposed defaults ("5f approved with proposed defaults, proceed to 5g"): (1) scheduled-start lateness window 60 minutes, configurable [PROVISIONAL]; (2) CAM-016 auto-pause above 20 % failures over ≥ 200 attempts and CAM-017 auto-cancel after 14 days paused with 48 h notice [PROVISIONAL]; (3) MongoDB-polling outbox until `REDIS_URL` is provided, then BullMQ fan-out, shared rate limits and per-wallet settlement dedup; (4) pricing market = E.164 country with an OTHER fallback [VERIFY Meta markets]. 5g (inbox and realtime) authorized. Mock WhatsApp provider only; no live messages. |
| D-050 | 03-12-2026: increment 5g approved with proposed defaults ("5g approved with proposed defaults, proceed to 5h"): (1) no business-initiated templates to BSUID-only contacts until opt-out signals by BSUID are supported; replies inside a window they opened are allowed; (2) strict support-agent assignment (take unassigned or release own); (3) realtime from MongoDB polling (3 streams per user) until Redis pub/sub; (4) erasure deletes internal notes about the person and strips message text, keeping billing/audit records. 5h (media) authorized. Mock media storage and mock scanner by default; no paid services. |
| D-051 | 03-12-2026: increment 5h approved with proposed defaults ("5h approved with proposed defaults, proceed to 5i"): (1) every file is malware-scanned, images included; (2) storage quota 1 GB per organization (PLACEHOLDER) until plans define it, customer-sent files not counted; (3) header media JPG/PNG, MP4/3GP, PDF; attachments also WebP, audio, Office; (4) header media that cannot be prepared pauses the campaign with funds kept reserved; (5) marketers see the media library only, not conversation files. 5i (admin + reporting) authorized. Mocks only; no live messages, payments or paid services. |

## Change control during Phase 5

| CR | Date | Change | Reason | Approval |
|---|---|---|---|---|
| CR-006 | 03-12-2026 | Platform UI theme: professional, messaging-app-inspired palette (teal header, green actions, chat canvas and bubbles), dark mode, tokens in `apps/web/src/theme/tokens.ts` with automated contrast tests; landing page redesigned; `/design` preview (non-production) | Project owner request: "update the UI theme like platform theme and UI should be professional and inspiration is taken from whatsapp" | Requested by owner; implemented; no WhatsApp logos or exact brand colours used |

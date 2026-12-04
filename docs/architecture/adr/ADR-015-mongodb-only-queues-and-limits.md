# ADR-015: MongoDB-only jobs, shared limits and realtime (no Redis)

**Status:** Accepted (owner, D-074, 04-12-2026) · **Date:** 04-12-2026 · **Supersedes:** ADR-006; the BullMQ part of ADR-013; the Redis pub/sub part of ADR-005 · **Requirements:** NFR-013/014/015, MSG-004/005, WA-011, FS-31/48/50/51

## Context
The owner decided that Redis is not used in any environment, including production (D-074). The earlier design used BullMQ on Redis for job delivery, Redis counters for shared limits, and Redis pub/sub for realtime fan-out. MongoDB was already the source of truth for all pending work (outbox, recipient states, pending settlements), and the outbox dispatcher already ran without Redis in development.

## Decision
1. **Jobs:** the transactional outbox (`outbox_events`) is the job queue. Workers claim due events with an atomic lease (`leaseUntil`, heartbeat), run idempotent handlers, and mark them done. Failures back off exponentially (2^n s, at most 5 min); after the attempt limit (default 8) an event is `dead`, visible in the admin console and replayable. Duplicate prevention is a unique `dedupKey`; delayed and scheduled jobs use `availableAt`. A crashed worker's claim is taken over when its lease expires. Campaign work stays on persisted recipient states.
2. **Shared limits** (`packages/core/src/ratelimit/shared.ts`): fixed-window counters (`rate_counters`, one atomic upsert per request) and leased slots (`stream_slots`). Both expire through TTL indexes. They are used for the per-user heavy-action limit, per-user realtime stream caps, and per-number WhatsApp send pacing across all workers (WA-011). Webhook IP limits stay in-process on purpose: they are a first-line flood guard, and signature checks still apply.
3. **Realtime:** SSE streams poll MongoDB for new inbox events (`eventsSince`, short interval, resumable with `Last-Event-ID`), so any web process can serve any user.
4. **Money and state:** unchanged. MongoDB transactions and the ledger remain the only financial record.

## Consequences
- One fewer service to secure, monitor and pay for. No eviction, TLS or quota risk from a second store.
- More MongoDB load: polling workers, polling SSE streams and one write per limited request. On Atlas M0 (shared, about 100 operations per second) this fits development and small pilots; load tests must confirm the capacity of the production tier (R47). Revisit only with load-test evidence and new owner approval.
- Latency of job pickup and realtime events is bounded by the poll intervals (about 1 to 2 s), not push.
- Verified in 6c by `jobs/queue.integration.test.ts` (producer and consumer, concurrent duplicate prevention, delayed jobs, backoff and dead letter, permanent errors, two concurrent workers, crash takeover, restart, outage recovery in memory mode) and `ratelimit/shared.integration.test.ts`, run on both the in-memory replica set and Atlas.

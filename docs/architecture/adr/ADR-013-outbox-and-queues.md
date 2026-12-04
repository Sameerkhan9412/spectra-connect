# ADR-013: Transactional outbox in MongoDB with BullMQ delivery

> **Amended (04-12-2026, D-074):** BullMQ delivery is superseded; the MongoDB outbox is itself the job queue. See ADR-015.

**Status:** Accepted (Gate 2, D-031) · **Date:** 02-12-2026 · **Requirements:** MSG-004/005, NFR-013/014/015, FS-31/48/50/51

## Context
Side effects (sends, notifications, realtime events) must not be lost or duplicated when processes or Redis fail. Redis is a delivery mechanism, not a source of truth (A10.2).

## Decision
- Business transactions write `outbox_events`; a leased dispatcher moves them into BullMQ with `jobId = eventId`; workers are idempotent and mark events done (LLD §7).
- Campaign work uses persisted recipient states as its own outbox (no per-recipient outbox rows), with self-rescheduling batch jobs for fairness.
- Ambiguous provider outcomes are never retried automatically (`unknown` + reconciliation).
- Retries: ≤ 5 with exponential backoff and jitter by default (per-queue table in LLD §7.2), DLQ with alert and replay.
- Recovery jobs rebuild Redis-held state (rate windows, per-org counters) from MongoDB after Redis loss.

## Consequences
- + No lost work on crashes; Redis outages degrade throughput, not correctness.
- − Extra writes per side effect; dispatcher latency (≤ 1 s idle poll, immediate on kick) adds slightly to end-to-end time; within NFR-005/006 budgets.
- Alternative "MongoDB change streams as the trigger" rejected for R1 (Atlas Free namespace restrictions, D3) but may replace polling later.

# ADR-006: Redis provider for development

> **Superseded (04-12-2026, D-074):** Redis is not used in any environment. See ADR-015.

**Status:** Accepted (Gate 2, D-030: option 1) · **Date:** 02-12-2026 · **Requirements:** NFR-013, SEC-006, D-012; PROVIDER_FACTS Q1–Q3

## Context
BullMQ needs Redis ≥ 6.2 with `maxmemory-policy noeviction` (verified). D-012 chose cloud dev services and asked us to verify Redis for BullMQ (TLS, limits, eviction). Verified 02-12-2026:

| Option | Cost | Limits | TLS | Fit for BullMQ dev |
|---|---|---|---|---|
| Redis Cloud free | ₹0 | 30 MB, 30 connections, **100 ops/s**, no persistence | **No** | Poor: no TLS (SEC-006 requires TLS to Redis), very low ops and connection limits |
| Upstash free | ₹0 | 250 MB, **500K commands/month**, 10K cmd/s | Yes | Usable only with care: BullMQ polls even when idle; Upstash itself recommends a fixed plan for BullMQ |
| Local Redis-compatible server (WSL2 + Redis, or a native Windows port) | ₹0 | Machine resources | Not needed on localhost | Best fidelity, but needs a **system-level install** (your approval; Docker is not used) |
| Paid fixed plan (Upstash fixed or Redis Cloud paid) | Monthly fee [VERIFY current price] | Higher | Yes | Good, but needs **spend approval** |

Design property that reduces the dependency: all pending work lives in MongoDB (outbox, recipients, pending settlements), so the web app runs and accepts work without Redis; workers catch up when Redis is available (FS-31). Unit tests need no Redis; CI uses a free Redis service container on GitHub Actions runners.

## Options and recommendation
1. **Upstash free for dev (recommended to start)**: TLS, ₹0, with BullMQ settings tuned for low idle command use (longer blocking/drain and stalled-check intervals, to be measured in Phase 4 against Upstash's command counter), workers started only when working on async features (and only the queues needed, via role flags), the outbox dispatcher not re-dispatching events whose BullMQ job still exists, and a usage alert at 70% of the monthly quota. If the quota proves insufficient, escalate to option 2 or 3 with a cost/approval request.
2. Local Redis-compatible install: requires your approval for a system-level install (e.g. enabling WSL2 [VERIFY availability on this Windows Server 2022 Evaluation build]).
3. Paid fixed plan: requires your spend approval and a cost estimate.

Redis Cloud free is rejected (no TLS).

## Consequences
- Option 1 keeps D-012's zero-cost cloud approach, with a known risk of interruptions when the monthly quota is exhausted (dev only, no data loss because MongoDB holds the state).
- Production Redis (Phase 9) must be a paid managed service with TLS, persistence, `noeviction` and capacity for D-011 loads; cost estimate before Gate 7.

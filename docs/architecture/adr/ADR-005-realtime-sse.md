# ADR-005: Realtime via Server-Sent Events + Redis pub/sub

> **Amended (04-12-2026, D-074):** Redis pub/sub is superseded; SSE streams poll MongoDB. See ADR-015.

**Status:** Accepted (Gate 2, D-031) · **Date:** 02-12-2026 · **Requirements:** INBOX-002, NFR-005, AUTH-007, U-15, A-12

## Context
The shared inbox needs server→client updates within 3 s (p95). Client→server actions (reply, assign) are ordinary authorized HTTP requests. Revoked sessions must lose their stream within 60 s.

## Options
1. **SSE from `apps/web` (Node runtime) with Redis pub/sub fan-out.**
2. Socket.IO in a separate `apps/realtime` service with the Redis adapter.
3. Client polling (e.g. every 5 s).

## Decision
Option 1. The traffic is one-way; SSE works over plain HTTP with cookies, reuses the same session and authz code, and needs no extra service. Streams re-validate the session every 30 s and react immediately to a `session.revoked` pub/sub signal. Events carry IDs only; clients refetch data through authorized APIs.

## Consequences
- + No extra deployable; same security model as other routes; simple to test.
- − Requires long-lived Node processes (fine for the Docker deployment target; not suitable for short-lived serverless functions).
- − Browsers limit concurrent HTTP/1.1 connections per domain; HTTP/2 in production removes this.
- Socket.IO rejected for now (A10.2: only if justified); typing indicators/presence (INBOX-010 collision awareness) use short HTTP heartbeats. Polling remains the automatic fallback when SSE is blocked.

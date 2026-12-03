# ADR-001: Modular monolith with separate web and worker processes

**Status:** Accepted (Gate 2, D-031) · **Date:** 02-12-2026 · **Requirements:** NFR-016, NFR-021, D-020

## Context
One developer, 228 R1 Must requirements, strong consistency needs around money, and D-020 asks for a modular monolith with independent workers.

## Options
1. Single Next.js process doing everything (jobs in the web process).
2. **Modular monolith: `apps/web` (Next.js) + `apps/worker` (Node/BullMQ), shared domain package.**
3. Microservices (billing, messaging, media, …).

## Decision
Option 2. Domain code lives once in `packages/core`, used by both processes. A separate realtime service is not created (ADR-005). Webhook ingress stays in `apps/web` as an isolated route group that can be scaled as its own replica pool of the same image.

## Consequences
- + One codebase, one transaction model, simple local dev; workers scale and deploy independently of the UI; long jobs never block requests.
- + Clear seams (modules + adapters) allow extracting a service later if needed.
- − Module boundaries need tooling (boundary lint) and discipline.
- − Two processes to run in dev (`pnpm dev` starts both via Turborepo).
- Option 1 rejected: serverless/request lifecycles are unsuitable for long-running dispatch and graceful shutdown (NFR-014). Option 3 rejected: distributed transactions around money and the operating cost are unjustified for this team and scale.

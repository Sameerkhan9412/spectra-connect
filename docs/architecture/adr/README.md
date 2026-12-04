# Architecture Decision Records

Format: context → options → decision → consequences. Status: Proposed, Accepted, Superseded. All ADRs below were accepted at Gate 2 (02-12-2026, D-031). Package versions are pinned in Phase 4 after checking current releases; no version numbers are assumed here.

| ADR | Title | Status |
|---|---|---|
| [001](ADR-001-modular-monolith.md) | Modular monolith with separate web and worker processes | Accepted |
| [002](ADR-002-monorepo-pnpm-turborepo.md) | pnpm workspaces + Turborepo monorepo | Accepted |
| [003](ADR-003-mongodb-mongoose.md) | MongoDB access with Mongoose, transactions and an in-process replica set for tests | Accepted |
| [004](ADR-004-auth-library.md) | Better Auth for identity; own tenancy and authorization | Accepted |
| [005](ADR-005-realtime-sse.md) | Realtime via Server-Sent Events + Redis pub/sub | Accepted; Redis pub/sub superseded by ADR-015 (MongoDB polling) |
| [006](ADR-006-redis-provider.md) | Redis provider for development | **Superseded** by ADR-015 (D-074: no Redis anywhere) |
| [007](ADR-007-email-provider.md) | Email adapter with a dev sink; vendor chosen in Phase 6 | Accepted |
| [008](ADR-008-malware-scanner.md) | Pluggable scanner: mock in dev, ClamAV container in staging/production | Accepted |
| [009](ADR-009-subscription-payments.md) | Subscription payments via per-period Razorpay Orders in R1 | Accepted |
| [010](ADR-010-money-representation.md) | Integer money: paise, micro-paise and basis points | Accepted |
| [011](ADR-011-message-archival.md) | Message archival and body redaction | Accepted |
| [012](ADR-012-audit-tamper-evidence.md) | Audit tamper evidence with daily hash digests | Accepted |
| [013](ADR-013-outbox-and-queues.md) | Transactional outbox in MongoDB with BullMQ delivery | Accepted; BullMQ delivery superseded by ADR-015 (the outbox is the queue) |
| [015](ADR-015-mongodb-only-queues-and-limits.md) | MongoDB-only jobs, shared limits and realtime (no Redis) | Accepted (D-074) |
| [014](ADR-014-api-contracts.md) | Zod-first contracts with generated OpenAPI 3.1 | Accepted |

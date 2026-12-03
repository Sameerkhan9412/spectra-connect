# Architecture Decision Records

Format: context → options → decision → consequences. Status: Proposed (awaiting Gate 2), Accepted, Superseded. Package versions are pinned in Phase 4 after checking current releases; no version numbers are assumed here.

| ADR | Title | Status |
|---|---|---|
| [001](ADR-001-modular-monolith.md) | Modular monolith with separate web and worker processes | Proposed |
| [002](ADR-002-monorepo-pnpm-turborepo.md) | pnpm workspaces + Turborepo monorepo | Proposed |
| [003](ADR-003-mongodb-mongoose.md) | MongoDB access with Mongoose, transactions and an in-process replica set for tests | Proposed |
| [004](ADR-004-auth-library.md) | Better Auth for identity; own tenancy and authorization | Proposed |
| [005](ADR-005-realtime-sse.md) | Realtime via Server-Sent Events + Redis pub/sub | Proposed |
| [006](ADR-006-redis-provider.md) | Redis provider for development (**needs your decision, G2-2**) | Proposed, decision needed |
| [007](ADR-007-email-provider.md) | Email adapter with a dev sink; vendor chosen in Phase 6 | Proposed |
| [008](ADR-008-malware-scanner.md) | Pluggable scanner: mock in dev, ClamAV container in staging/production | Proposed |
| [009](ADR-009-subscription-payments.md) | Subscription payments via per-period Razorpay Orders in R1 | Proposed |
| [010](ADR-010-money-representation.md) | Integer money: paise, micro-paise and basis points | Proposed |
| [011](ADR-011-message-archival.md) | Message archival and body redaction | Proposed |
| [012](ADR-012-audit-tamper-evidence.md) | Audit tamper evidence with daily hash digests | Proposed |
| [013](ADR-013-outbox-and-queues.md) | Transactional outbox in MongoDB with BullMQ delivery | Proposed |
| [014](ADR-014-api-contracts.md) | Zod-first contracts with generated OpenAPI 3.1 | Proposed |

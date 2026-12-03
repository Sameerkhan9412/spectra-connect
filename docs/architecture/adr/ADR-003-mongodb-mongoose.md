# ADR-003: MongoDB access with Mongoose, transactions and an in-process replica set for tests

**Status:** Accepted (Gate 2, D-031) · **Date:** 02-12-2026 · **Requirements:** BILL-010, TEN-007, NFR-016, D-012, D-020; PROVIDER_FACTS D1–D4

## Context
MongoDB is mandatory (no database replacement without approval). Money operations need multi-document transactions on a replica set. Atlas Free gives a 3-node replica set but only 0.5 GB, 100 ops/s and no backups (verified 02-12-2026), so it is suitable only for development. Tests must exercise real transactions.

## Options
1. **Mongoose** (schemas, middleware for the tenant guard, wide adoption).
2. Native MongoDB Node driver + Zod schemas.
3. Prisma (MongoDB connector).

## Decision
Option 1 with constraints:
- Strict schemas, `lean()` reads, explicit indexes in code with `autoIndex` off in production (indexes created by migration scripts).
- Money and state-machine updates use conditional `updateOne` / `findOneAndUpdate`, never load-modify-save.
- `Long`/`Int64` for paise (ADR-010); a schema type wrapper converts to `bigint` at the boundary.
- The tenant guard is a Mongoose query middleware (LLD §3).
- Transactions via `withTxn` (LLD §5), majority writes, snapshot reads.
- Integration and concurrency tests use **`mongodb-memory-server` in replica-set mode** (a project devDependency that downloads a MongoDB binary into the project cache; no system-wide install). Dev uses Atlas Free. A Phase 4 smoke test proves transactions work on Atlas Free (D4 is only PARTIAL).

## Consequences
- + Middleware enables tenant enforcement; schemas document the data model; good ecosystem.
- − Mongoose overhead on hot paths; mitigated with `lean()` and native-driver access (via the same connection) for bulk settlement writes where needed.
- Prisma rejected: its MongoDB support lags in transactions and features; native driver rejected as the default because we would rebuild middleware the tenant guard relies on.
- Atlas Free is never used for performance testing (R9).

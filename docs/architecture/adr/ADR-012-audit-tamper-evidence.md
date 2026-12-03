# ADR-012: Audit tamper evidence with daily hash digests

**Status:** Accepted (Gate 2, D-031) · **Date:** 02-12-2026 · **Requirements:** AUDIT-003, BR-002, THREAT_MODEL T25

## Context
AUDIT-003 asks to evaluate hash-chaining. A per-entry hash chain (`prevHash`) serializes all audit writes per scope, adding contention to every audited action.

## Options
1. Per-entry hash chain.
2. **Daily digest:** a scheduled job computes, per scope (org/platform) and day, a SHA-256 hash over the ordered entries (and the same for wallet ledgers), chained to the previous day's digest, stored in `audit_digests` and also written to the log sink.
3. No tamper evidence beyond insert-only permissions.

## Decision
Option 2, plus insert-only application code paths and a separate, more privileged DB user for migrations. Verification re-computes digests and raises a Critical alert on mismatch. Ledger integrity is additionally covered by `seq` uniqueness and reconciliation (BILLING_DESIGN §9).

## Consequences
- + No write-path contention; detects modification or deletion after the digest is taken.
- − Changes made within the same day before the digest are detected only by other controls; exporting digests outside the database (Phase 9) strengthens this.

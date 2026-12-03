# ADR-011: Message archival and body redaction

**Status:** Accepted (Gate 2, D-031) · **Date:** 02-12-2026 · **Requirements:** NFR-016, PRIV-004, D-026 (retention provisional)

## Context
~36.5 M messages/year at D-011 load. Bodies are retained 12 months (D-026, provisional), metadata longer for billing and reporting.

## Decision
- A daily retention job redacts `body` (and template parameters) of messages older than 12 months, keeping metadata and billing fields; purges are audited (PRIV-004).
- A monthly archival job moves message documents older than 13 months into `messages_archive` (same schema, fewer indexes: `{organizationId, createdAt}` and `{provider, providerMessageId}`), in batches, idempotently (copy → verify → delete). Reports over archived periods read both collections.
- The hot `messages` collection therefore stays bounded to ~13 months, keeping NFR-002 query targets achievable.
- Later options (Phase 9, cost-dependent): Atlas Online Archive or time-based sharding; not needed for D-011 volumes.

## Consequences
- + Bounded working set; simple implementation.
- − Two collections to query for old reports; handled in the reporting repository.

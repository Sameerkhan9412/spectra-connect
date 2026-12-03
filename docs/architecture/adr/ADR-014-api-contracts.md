# ADR-014: Zod-first contracts with generated OpenAPI 3.1

**Status:** Accepted (Gate 2, D-031) · **Date:** 02-12-2026 · **Requirements:** API-001/005, SEC-002

## Decision
- Request/response schemas are defined once in Zod (`packages/validation`), used for runtime validation in handlers and jobs, and converted to OpenAPI 3.1 for the public API (R2) with a generator (library chosen in Phase 4).
- The hand-written draft `docs/architecture/api/openapi.yaml` is the Gate 2 contract proposal; in Phase 4 it is replaced by the generated document, and contract tests fail on drift.
- Internal dashboard endpoints follow the same error and pagination conventions (API_DESIGN) but are not published.

## Consequences
- + One source of truth; validation and docs cannot diverge.
- − Generator limitations may require small schema annotations.

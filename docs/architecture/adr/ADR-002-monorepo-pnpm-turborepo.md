# ADR-002: pnpm workspaces + Turborepo monorepo

**Status:** Accepted (Gate 2, D-031) · **Date:** 02-12-2026 · **Requirements:** NFR-021, D-015 (pnpm via Corepack authorized for Phase 4), master prompt A10.2

## Context
Two apps share many packages (domain, adapters, validation, UI). The master prompt proposes pnpm + Turborepo, "subject to review".

## Options
1. **pnpm workspaces + Turborepo.**
2. pnpm workspaces only (scripts with `pnpm -r`).
3. Nx.
4. npm workspaces.

## Decision
Option 1. pnpm gives strict, fast, disk-efficient installs and a lockfile; Turborepo adds task graph caching for build/lint/test/typecheck with minimal configuration. pnpm is enabled through Corepack inside the project (no global install), as authorized for Phase 4.

## Consequences
- + Fast CI with cached tasks; consistent scripts; strict dependency boundaries (no phantom dependencies).
- − One more tool to learn; Turborepo remote caching is **not** used (it would send build artifacts to a service; needs approval).
- Nx rejected as heavier than needed; npm workspaces rejected for weaker strictness and speed. If Turborepo adds no value in practice, option 2 is a cheap fallback.

# Spectra Connect — Design System

| Field | Value |
|---|---|
| Version | 0.1 (Phase 3 draft for approval) |
| Date | 02-12-2026 |
| Stack | Tailwind CSS + shadcn/ui (Radix primitives) in `packages/ui` (D-020); icons: Lucide |
| Branding | All brand values are runtime configuration (PLAT-001); values below are defaults |

## 1. Foundations

### 1.1 Design tokens (CSS variables, light and dark)

> **CR-006 (03-12-2026, requested by the project owner): platform theme updated to a professional, messaging-app-inspired look.** Deep teal header, green primary actions, warm chat canvas, soft green outgoing and white incoming chat bubbles, yellow internal notes, status colours with soft backgrounds; full dark mode. It is our own palette: WhatsApp's brand colours, logo and trade dress are not reused, and the footer states non-affiliation. **The single source of truth is `apps/web/src/theme/tokens.ts`** (injected as CSS variables by the root layout and mapped to Tailwind utilities in `globals.css`); `tokens.test.ts` verifies 25 WCAG AA contrast pairs in both modes, and Playwright runs axe colour-contrast checks on `/` and `/design` in light and dark mode. The table below is superseded by that file; a live preview is at `/design` (not served in production).

Tokens are CSS custom properties consumed by Tailwind. Brand values come from platform branding settings; semantic tokens never change meaning.

| Token | Light default | Dark default | Use |
|---|---|---|---|
| `--brand` | `#0F766E` (teal 700) | `#2DD4BF` (teal 400) | Primary actions, focus accents |
| `--brand-foreground` | `#FFFFFF` | `#042F2E` | Text on brand |
| `--background` | `#FFFFFF` | `#0B1220` | Page |
| `--surface` | `#F8FAFC` | `#111827` | Cards, panels |
| `--foreground` | `#0F172A` | `#E5E7EB` | Body text |
| `--muted-foreground` | `#475569` | `#9CA3AF` | Secondary text |
| `--border` | `#E2E8F0` | `#1F2937` | Dividers, inputs |
| `--success` | `#15803D` | `#4ADE80` | Delivered, Read, Credited, Ready |
| `--info` | `#1D4ED8` | `#60A5FA` | Sent, In review, Sending |
| `--warning` | `#B45309` | `#FBBF24` | Outcome unknown, Paused, Past due, Checking file |
| `--danger` | `#B91C1C` | `#F87171` | Failed, Rejected, Amount owed, destructive actions |
| `--neutral` | `#475569` | `#9CA3AF` | Draft, Queued |
| `--note` | `#FEF3C7` | `#3B2F0B` | Internal notes surface |

Contrast rule: every text/background pair ≥ 4.5:1 (≥ 3:1 for large text and UI components) in both themes; brand colours supplied by admins are checked on save and rejected (or auto-adjusted for text use) if they fail (ACCESSIBILITY_PLAN §3). The default values above are proposals; contrast is verified with an automated check in Phase 4 before they are fixed.

**Dark mode:** supported (system preference + user toggle) because the token approach makes it cheap; can be deferred to R1.1 if schedule requires (Should).

### 1.2 Typography
- Font: system UI stack by default (`ui-sans-serif, system-ui, "Segoe UI", Roboto, "Noto Sans", sans-serif`), which covers Indian-language glyphs in customer names without loading web fonts (performance, NFR-008). A brand font can be configured later.
- Scale (rem): 0.75 caption · 0.875 small/table · 1 body · 1.125 lead · 1.25 h4 · 1.5 h3 · 1.875 h2 · 2.25 h1. Line height 1.5 body, 1.25 headings. Minimum body size 16 px on mobile inputs (prevents iOS zoom).
- Numbers: tabular figures (`font-variant-numeric: tabular-nums`) in tables, counters and money.

### 1.3 Spacing, radius, elevation
- 4 px base grid: 4, 8, 12, 16, 24, 32, 48, 64.
- Radius: 6 px controls, 10 px cards, full for badges/avatars.
- Elevation: borders preferred; shadows only for overlays (menus, dialogs, toasts).

### 1.4 Layout and breakpoints
`sm 640` · `md 768` · `lg 1024` · `xl 1280` · `2xl 1536`. Content max width 1280 px for forms/reports; inbox and tables use full width. Minimum supported width 360 px without horizontal scroll (NFR-010), except data tables, which switch to cards below `md`.

### 1.5 Motion
150–200 ms ease-out for overlays and toasts; no motion conveys meaning alone; `prefers-reduced-motion` disables non-essential animation (progress bars update without animation).

## 2. Components

Base: shadcn/ui components copied into `packages/ui` and adapted. Project-specific components:

| Component | Purpose | Key behaviour |
|---|---|---|
| `StatusBadge` | All status display (UX_SPEC §4.2) | Text + icon + tone; maps system state via one table; `aria-label` includes the explanation |
| `Money` | Format paise → `₹1,00,000.00` | Accepts integer/bigint paise only; never floats; optional "estimate" label |
| `BalanceSummary` | Available / Reserved / On hold / Owed | Owed shown only when > 0 with danger tone and explanation |
| `CostEstimate` | Estimate + pricing date + balance after + shortfall | Used in campaign review, inbox composer, test send |
| `DateTime` | Org-timezone display | Relative + absolute (tooltip and accessible text) |
| `WindowIndicator` | Service window remaining | Text "3 h 12 m left"; updates each minute; announces closing politely (`aria-live="polite"` once at 15 min) |
| `ConsentBadges` | Per-scope consent (marketing, utility, authentication) | Icons + text; opted-out prominent |
| `EligibilityBreakdown` | Campaign excluded-by-reason table | Counts + download excluded list |
| `ConfirmDialog` | Levels in UX_SPEC §4.5 | Focus trap, labelled consequence text, typed confirmation variant |
| `ReauthDialog` | Password + TOTP within 5 min | Resumes the original action |
| `DisabledReason` | Disabled control + reason text + fix link | Reason is visible text, linked via `aria-describedby` |
| `EmptyState`, `ErrorState`, `PageSkeleton` | Standard states (UX_SPEC §4.1) | Request ID shown on errors |
| `DataTable` | Cursor-paginated tables | Sortable headers with `aria-sort`; card layout below `md` |
| `FilterBar` | Chips + query-string sync | Keyboard operable |
| `ProgressCounters` | Campaign live counters | Updates without moving layout; "Updated x s ago" |
| `WhatsAppPreview` | Template/message preview | Accessible text alternative of the rendered message |
| `FileDropzone` | Upload with client pre-checks | Keyboard and button alternative; per-category limits |
| `Banner` | Global and page banners | Severity order; dismissible only when non-critical |
| `OrgSwitcher` | Switch active org | Server-side switch; reloads app state |
| `RoleSelect` | Grantable roles only (TEN-004) | Options come from the server for the current actor |

## 3. Content style (microcopy)
- Plain English, second person, short sentences; Indian English spelling (e.g. "organisation" in prose is acceptable but UI uses "organization" consistently — **one spelling decided in Phase 4 and enforced in copy lint**; default: "organization" to match code and docs).
- Buttons name the action and object: "Launch campaign", "Reserve ₹2,450.00 and launch", not "OK".
- Errors say what happened, why, and what to do: "Payment not confirmed yet. We'll credit your wallet as soon as Razorpay confirms it. You don't need to pay again."
- Never blame the user; never expose internal codes except the request ID.
- Money and time always formatted by components, never by string concatenation.
- All UI strings live in message catalogues (even though R1 is English-only, A-03), enabling later localisation.

## 4. Branding configuration (PLAT-001)
Configurable: product name, logo (light/dark), favicon, brand colour (validated for contrast), support email/URL, legal URLs. The brand name appears via `{brandName}` in copy; no hardcoded product name in components (lint rule).

## 5. Implementation notes for Phase 4
- `packages/ui` exports components + Tailwind preset with tokens; Storybook is **optional** (adds weight; decide in Phase 4) — alternatively a `/dev/ui` gallery page in the web app for visual checks.
- Visual regression is not planned for R1 (cost/benefit); axe checks run in Playwright.

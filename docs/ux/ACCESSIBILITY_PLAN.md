# Spectra Connect — Accessibility Plan

| Field | Value |
|---|---|
| Version | 0.1 (Phase 3 draft for approval) |
| Date | 02-12-2026 |
| Target | WCAG 2.2 Level AA (NFR-009) for the public site, auth, tenant app and admin area |
| Note | This plan describes how conformance will be designed and tested. It is not a conformance claim; conformance is reported only after Phase 7/8 testing |

## 1. Scope and key journeys
Core journeys for manual testing: J1 sign-up/onboarding (incl. MFA), J3 import, J4 template, J5 campaign wizard and live view, J6 inbox, J7 recharge, J8 renewal, and the admin pricing and refund flows.

## 2. Design requirements by WCAG area

| Area | Requirement | WCAG 2.2 refs |
|---|---|---|
| Keyboard | Every action reachable and operable by keyboard; logical tab order; visible focus (2 px brand outline + offset, ≥ 3:1 contrast); no keyboard traps except intentional dialog focus traps with Escape | 2.1.1, 2.1.2, 2.4.3, 2.4.7, 2.4.11 (focus not obscured: sticky headers/footers must not cover the focused element) |
| Skip links & landmarks | "Skip to main content"; `header`, `nav`, `main`, `aside` landmarks; one `h1` per page; heading hierarchy | 2.4.1, 1.3.1, 2.4.6 |
| Names & roles | Radix/shadcn primitives with correct roles; icon-only buttons have accessible names; status badges expose text | 4.1.2, 1.1.1 |
| Colour & contrast | Text ≥ 4.5:1, large text and UI components ≥ 3:1, in both themes; status never by colour alone (text + icon) | 1.4.3, 1.4.11, 1.4.1 |
| Reflow & zoom | Two targets: WCAG reflow at 320 CSS px (400% zoom of 1280 px) with no two-dimensional scrolling except data tables/canvas, and the product target of 360 px physical width (NFR-010); 200% text resize; tables switch to cards | 1.4.10, 1.4.4 |
| Hover/focus content | Popovers (ⓘ) and tooltips are dismissible (Escape), hoverable and persistent until dismissed; essential information is never only in a tooltip | 1.4.13 |
| Page titles & route changes | Unique `<title>` per page ("Campaigns · Acme Retail · {brandName}"); on client-side navigation focus moves to the page `h1` and the new title is announced | 2.4.2, 2.4.3 |
| Label in name | Visible button text is included at the start of the accessible name (e.g. icon+text buttons) | 2.5.3 |
| Orientation | No orientation lock; inbox and wizards work in portrait and landscape | 1.3.4 |
| Toasts with actions | Toasts that contain actions (Undo, View) stay until dismissed or for ≥ 20 s and pause on hover/focus; the action is also available elsewhere | 2.2.1 |
| Text spacing | Layout tolerates increased letter/word/line spacing | 1.4.12 |
| Forms | Visible labels; required marked in text; errors in text, linked with `aria-describedby`, error summary on submit; autocomplete attributes on auth fields; no CAPTCHA-only auth; paste allowed for passwords and codes | 3.3.1, 3.3.2, 3.3.3, 1.3.5, 3.3.8 (accessible authentication) |
| Redundant entry | Wizards keep previously entered values; no re-entry in multi-step flows | 3.3.7 |
| Target size | Pointer targets ≥ 24 × 24 CSS px (44 px preferred on touch) | 2.5.8 |
| Dragging | Every drag interaction (file drop, React Flow nodes in R2, reordering) has a non-drag alternative | 2.5.7 |
| Time limits | Session timeout warnings with "Stay signed in" (≥ 20 s notice); OTP/MFA flows explain time limits; no auto-advancing content | 2.2.1 |
| Live updates | Inbox new messages announced politely and rate-limited (summary "3 new messages"), not every SSE event; campaign counters not announced continuously (update on demand via "Refresh summary" for screen readers); toasts use `role="status"`; errors use `role="alert"` | 4.1.3 |
| Motion | Respect `prefers-reduced-motion` | 2.3.3 (AAA, adopted as good practice) |
| Consistent help | Help link in the same place on every page | 3.2.6 |
| Media | Customer audio/video come from WhatsApp without captions; the UI provides transcripts only if supplied (not in scope); app's own instructional media (if any) captioned | 1.2.x |
| Charts (reports) | Every chart has a data table alternative and a text summary | 1.1.1, 1.3.1 |
| Language | `lang="en-IN"`; customer message content marked `lang` when known from contact language | 3.1.1, 3.1.2 |

## 3. Component-level requirements
- `StatusBadge`: text visible; icon `aria-hidden`; tooltip content also in accessible description.
- `ConfirmDialog` / `ReauthDialog`: `role="dialog"` with `aria-labelledby`/`aria-describedby`; initial focus on the least destructive action; Escape cancels; focus returns to the trigger.
- `DataTable`: `<table>` semantics with header scope, `aria-sort`; row actions in a menu button with an accessible name including the row label.
- `WindowIndicator` and timers: announced at most once at a threshold; not a live region that updates every minute.
- `WhatsAppPreview`: visual preview `aria-hidden` plus a text equivalent ("Header: image. Body: Hi Asha, your order…").
- Inbox: thread is a list with each message labelled by direction, time and status; composer reachable with a shortcut (documented, configurable, no single-character shortcuts without modifier, 2.1.4).
- Brand colour validation on save (DESIGN_SYSTEM §1.1).

## 4. Testing
| Level | Tool / method | When | Pass criterion |
|---|---|---|---|
| Lint | `eslint-plugin-jsx-a11y` | Every commit (CI) | No errors |
| Component | Testing Library queries by role/label; axe in unit tests for `packages/ui` | Phase 4–5 | No violations |
| E2E | Playwright + `@axe-core/playwright` on key pages in both themes and at 360 px | Every PR (CI) | Zero serious/critical violations (NFR-009) |
| Manual keyboard | Checklist per journey (§1) | End of each Phase 5 feature; Phase 7 | All tasks completed by keyboard only |
| Screen reader | NVDA + Firefox/Chrome on Windows (available on this machine without purchase [VERIFY install approval if needed]); VoiceOver on iOS/macOS if a device is available (CONFIRM WITH CLIENT) | Phase 7 | Core journeys completable |
| Zoom/reflow | 200% text, 400% zoom, 360 px viewport | Phase 7 | No loss of content or function |

Results are recorded with actual commands and outcomes in `project-management/TEST_REPORT.md`; unexecuted checks are reported as NOT EXECUTED, never as passed.

## 5. Known risks
- React Flow (R2) canvas accessibility is limited; mitigated by the outline/list editing mode (UX_SPEC §6).
- Razorpay Checkout is a third-party overlay whose accessibility we do not control; we document it and keep our pre- and post-payment pages accessible.
- Meta Embedded Signup is a third-party popup; same approach.

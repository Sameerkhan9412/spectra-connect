# ADR-009: Subscription payments via per-period Razorpay Orders in R1

**Status:** Accepted (Gate 2, D-031) · **Date:** 02-12-2026 · **Requirements:** BILL-002/003, SM-004, U-08; PROVIDER_FACTS P1–P4

## Context
₹1,999/month per org (GST-exclusive, provisional). Razorpay offers Orders (one-off payments) and a Subscriptions API (plans, mandates via card/UPI AutoPay/eMandate, events authenticated, activated, charged, pending, halted, …). UPI AutoPay limits were not verified.

## Options
1. **Per-period Orders:** the platform creates a renewal order each period; the owner/billing manager pays via Checkout; reminders before due date; 7-day grace (D-027).
2. Razorpay Subscriptions API with automatic charges.

## Decision
Option 1 for R1. It reuses the recharge flow exactly (server-side order, verified capture, sweeper, idempotent credit), so there is one payment code path to secure and test (TEST-004). A daily renewal job moves subscriptions through SM-004 (reminders at 7, 3 and 1 days before period end; past_due at period end; suspended after grace).

Option 2 is re-evaluated for R2 behind the same `PaymentsProvider` interface once mandate limits and the event model are verified in test mode.

## Consequences
- + Smallest secure surface; no mandate handling in R1; works for all payment methods Checkout supports.
- − Manual renewal adds friction and may increase churn (past_due cases); mitigated by reminders and the grace period.
- Subscription payments never touch the wallet (BILL-004); disputes on them affect only subscription state (BILL-021).

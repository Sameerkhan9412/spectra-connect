# Spectra Connect — Billing and Wallet Design

| Field | Value |
|---|---|
| Version | 0.1 (Phase 2 draft for Gate 2) |
| Date | 02-12-2026 |
| Normative inputs | SRS §3.9 (BILL-*), §4 (BR-*), §5 posting table, SM-003/004/005/009, D-006, D-027 |
| Related | [Data model](DATA_MODEL.md) §3.6 · [Sequences](SEQUENCES.md) S2, S6 · [Provider facts](PROVIDER_FACTS.md) |

> Production billing remains blocked by PG-1 (managed-billing eligibility), PG-2 (legal/tax) and PG-3 (verified pricing). This design does not claim regulatory compliance (RBI, GST, DPDP); those require qualified review.

## 1. Principles

1. **MongoDB is the only financial source of truth.** Redis, BullMQ and caches never hold balances or decide money outcomes.
2. **The wallet document is the serialization point.** Every money-changing transaction reads the wallet, appends ledger entries with consecutive `seq` values, and updates the wallet with a conditional `{_id, version}` match. Concurrent writers therefore conflict and retry instead of interleaving incorrectly.
3. **Append-only ledger with per-bucket deltas** (SRS §5 posting table). Each entry stores `deltas`, `amountPaise` (total effect) and `balancesAfter`.
4. **Idempotency is a unique index, not a check-then-insert.** `wallet_ledger {walletId, idempotencyKey}` is unique; a replayed operation fails the insert, aborts the transaction and is treated as "already applied".
5. **Integer arithmetic only.** Paise as `Long` in MongoDB and `bigint` in TypeScript money code (`packages/billing-math`). A lint rule bans `number` arithmetic on fields typed `Paise`/`MicroPaise`.
6. **No external call inside a transaction.** Provider calls happen before (with idempotent intent records) or after (driven by persisted state).

## 2. Wallet buckets and invariants

| Bucket | Field | Meaning |
|---|---|---|
| A | `availablePaise` | Spendable credits |
| R | `reservedPaise` | Funds held for queued/submitted/unknown messages |
| H | `holds.refundPendingPaise + holds.disputePaise` | Funds held for refunds in flight and open disputes |
| O | `outstandingPaise` | Amounts owed that could not be taken from A |

Invariants (checked by property tests, by an assertion inside every money transaction in non-production, and by reconciliation BILL-024(c)):
- I1: A ≥ 0, R ≥ 0, each hold ≥ 0, O ≥ 0 (BR-001, BR-029).
- I2: for each bucket, Σ ledger deltas = bucket balance.
- I3: Σ ledger `amountPaise` = A + R + H − O.
- I4: O > 0 ⇒ new reservations are refused (BR-029, BR-011).
- I5: for each reservation, `totalPaise = heldPaise + settledLinePaise + releasedPaise`, `heldPaise = Σ amounts of open lines`, and `openLineCount = 0 ⇔ status = closed` (zero-amount lines, e.g. zero-price or `direct`-mode free sends, are open lines with amount 0 until closed, so `heldPaise = 0` does not by itself mean closed). Definitions: `heldPaise` = Σ amounts of lines in `held` **or** `pending_reconciliation` (funds stay held, SM-003; `pendingReconciliationPaise` is an informational subset of `heldPaise`); `settledLinePaise` = Σ full line amounts consumed by SETTLE (when p < line, the residual `line − p` returns to A inside the SETTLE entry and is reported separately as `returnedPaise`, which is not part of I5); `releasedPaise` = Σ line amounts released. Re-pricing (§4.3) adjusts `totalPaise` by its aggregate RESERVE and RELEASE entries.
- I6: R = Σ `heldPaise` over all reservations of the wallet (closed reservations have `heldPaise = 0`).
- Every transition in §5 has a property test asserting I5 and I6 before and after.

### 2.1 Posting engine

`packages/billing-math` exposes one pure function per SRS §5 entry type:

```ts
post(wallet: Balances, op: Op): { deltas: Deltas; amount: bigint; after: Balances }
```

Rules implemented exactly as the posting table, including the "outstanding rule": any op that increases A is followed by `OUTSTANDING_SETTLED(min(A, O))` in the same transaction. The billing service composes a list of ops, runs them through `post` sequentially (so splits such as SETTLE's available/outstanding split use the correct running balance), then writes the entries and the final balances. Property tests (fast-check) generate random op sequences and assert I1–I3 after every step.

## 3. Pricing

### 3.1 Version resolution (BILL-022)

For a send at time *t* for org *o* on plan *p*: pick the `verified` version with the latest `effectiveFrom ≤ t` in scope `org:o`; else `plan:p`; else `global`. Exactly one effective version per scope is guaranteed by validation on verification (no two verified versions of one scope with the same `effectiveFrom`). In production, if no verified version with an official `sourceUrl` exists, sending is refused (BILL-025, PG-3). In dev/test, seeded **synthetic** versions marked `synthetic: true` are allowed only when `BILLING_ALLOW_SYNTHETIC_PRICING=true` (refused at startup in production config). No Meta price is ever hardcoded (D-006).

### 3.2 Price computation (BILL-023, U-07)

Provider cost `c` is stored in micro-paise (1 paise = 10,000 µp). If the source currency is not INR, `c = round_half_up(sourceAmount × fxRate)` is computed **once when the version is created** and stored with the FX source and date, so sends never use floating point or live FX.

```
fixed markup m (paise):   priceMicro = c + m × 10_000
bps markup b:             priceMicro = c × (10_000 + b) / 10_000      (exact rational; numerator kept as bigint)
tenant price p (paise) =  ceil(priceMicro / 10_000)                   (the single rounding point)
```

Below-cost check: `p × 10_000 < c` requires `belowCostApproved` on the version (audited). GST is never part of `p` (BR-023); it applies only to recharges and subscription payments.

### 3.3 Reservation price and category (U-21 proposal)

Each line reserves `p` for (template's **provider-assigned** category, recipient market) from the version pinned at reservation (BR-005). Proposed resolution of U-21: do **not** over-reserve at the highest category. If the provider bills a different category (BR-025), the difference is settled from A, then O, using the snapshot version. Rationale: over-reserving marketing prices on utility campaigns would lock large amounts on every campaign, while reclassification is rare and already covered by O. **Decision requested at Gate 2.**

Recipient market is derived from the E.164 country code via a maintained mapping table (`provider_limits`, versioned with source) [VERIFY Meta market definitions].

## 4. Reservations

### 4.1 Campaign reservation (BILL-013, CAM-005/006)

Reserving 10,000 individual lines inside one transaction would exceed safe transaction size on small clusters, so lines are **pre-materialized outside the transaction and activated atomically**:

The launch endpoint validates the request, takes the launch lock and returns **202** (`status: launching` shown in the UI); steps 2–4 run in a `campaign-launch` job so large audiences never run inside an HTTP request (NFR-002).

1. **Launch lock.** Conditional update: campaign `{status ∈ launchable, launchAttemptId: null}` → set `launchAttemptId = new ObjectId`. A second concurrent launch matches nothing and gets 409.
2. **Materialize snapshot** (outside a transaction, in batches of ≤ 500 inserts): evaluate the audience once, deduplicate by contact, resolve variables, run launch-time eligibility (for the estimate and exclusions only; dispatch re-checks), resolve the pricing version and compute each line price. Insert `campaign_recipients` with `launchAttemptId` (unique `{campaignId, launchAttemptId, contactId}`). Excluded recipients get `line.amountPaise = 0` and `line.status = released` from the start.
3. **Activate (T2, one transaction):** read wallet; require O = 0 and A ≥ total; post `RESERVE(total)`; insert `reservations {totalPaise: total, heldPaise: total, lineCount, openLineCount}`; set campaign `status = running`, `reservationId`, `committedAttemptId = launchAttemptId`; verify the pinned pricing version is still the effective one (else abort and re-price); audit; outbox `campaign.dispatch`.
4. **Failure:** insufficient funds → transaction aborted, campaign keeps its status, `launchAttemptId` cleared, response 402-style business error with shortfall (no partial launch, BR-010). Orphan recipients of uncommitted attempts are deleted by a cleanup job (they are never read: the runner filters on `committedAttemptId`).

Lines are embedded in recipients (`recipient.line`), so line transitions update one document plus reservation counters plus the wallet.

### 4.2 Scheduled campaigns

No funds are reserved while `scheduled` (CAM-006). At start time the scheduler runs steps 1–4; failure → `failed_insufficient_funds` + notification (FS-13); start later than the lateness window → `failed_missed` (FS-33).

### 4.3 Re-pricing after a provider category change (TPL-008)

Re-pricing is **eager and batched while the campaign is held**, so every line always carries its true current amount (no lazy promotion; revised after the re-check findings RC-01/RC-02/RC-07, CR-004):

1. **Hold.** The campaign is `paused` (TPL-008) with `campaign.repricing = {targetGeneration: g + 1, state: running}`. The runner refuses to claim recipients while `repricing` is set (checked in the claim filter). The re-pricing job first waits until no recipient of the campaign is `dispatching` with a live lease (in-flight batches finish or are fenced by lease expiry, LLD §8).
2. **Batches of ≤ 150 recipients** in `pending` state with `line.status = held` and `line.generation = g` (the set is defined by this filter and therefore fixed: dispatch is stopped). For each batch, **one transaction**: compute each new price from the pinned new pricing snapshot; conditional update of each line `{generation: g} → {generation: g+1, amountPaise: new, unitPriceMicroPaise, pricingVersionId, category}`; post aggregate `RELEASE(Σ old)` and `RESERVE(Σ new)` with keys `reprice:{reservationId}:{g+1}:{firstRecipientId}:{lastRecipientId}`; reservation `totalPaise` and `heldPaise` += Σ new − Σ old; require O = 0 and A ≥ Σ new − Σ old for this batch. A crash or retry re-selects only lines still at generation g, so no line is re-priced twice.
3. **Insufficient funds** in any batch → the job stops; already re-priced lines keep their new amounts (all invariants hold after every batch); the campaign stays paused with "Re-pricing needs ₹X more"; after a recharge, resume continues with the remaining generation-g lines.
4. **Finish.** When no `pending` + `held` line remains at generation g: `campaign.lineGeneration = g + 1`, `repricing` cleared, and the campaign may resume (guards re-run).
5. Lines not in `pending` (submitted, settled, released) keep their amounts and settle per BR-025. Release, cancel (BILL-015), CAM-017 auto-cancel, a later second re-pricing and reconciliation all use the line's **stored** amount, which is always current, so no "effective amount" logic is needed. Release keys include the generation (`release:{lineId}:{gen}`).
6. Messages are keyed by `recipientId` (not by generation): a recipient that was claimed and returned to `pending` before any provider attempt reuses its existing `queued` message, whose billing snapshot is refreshed from the current line when it is claimed again (RC-07).

### 4.4 Single-send reservation (BILL-029)

T3 creates the reservation with one inline line, the message (`queued`) and the outbox event in one transaction. Free-form messages inside the window reserve the `service` price because service messages are billable beyond the provider's free monthly allowance (PROVIDER_FACTS M17); they settle only when the status webhook says `billable = true`, otherwise the line is released. A resolved price of zero records an explicit zero reservation so every send has the same lifecycle.

## 5. Line lifecycle and settlement

| Event | Line transition (SM-003) | Ledger | Idempotency key |
|---|---|---|---|
| Recipient-level guard exclusion at dispatch (LLD §8; campaign-level blockers pause instead) | held → released | RELEASE(line) | `release:{lineId}:{gen}` |
| Non-retryable provider failure, non-billable | held → released | RELEASE(line) | `release:{lineId}:{gen}` |
| Ambiguous submission | held → pending_reconciliation (`line.deadlineAt = now + 72 h`, D-027) | — | — |
| Submission accepted | line stays held; `line.deadlineAt = now + 30 days` (delivery wait, BILL-016) | — | — |
| Billable event: normalized by the adapter **only from `delivered` or `read`** status events with `pricing.billable = true` (Meta charges on delivery; `pricing` also appears on `sent`, which is ignored for billing; PROVIDER_FACTS M17/M18) | held / pending_reconciliation → settled | SETTLE(p, line) | `settle:{messageId}` |
| `delivered`/`read` with `pricing.billable = false` (free tier, free entry point) | → released | RELEASE(line) | `release:{lineId}:{gen}` |
| Terminal failure (`failed`) without a billable event | held / pending_reconciliation → released | RELEASE(line) | `release:{lineId}:{gen}` |
| Delivery-wait deadline (submitted/sent, never delivered or failed) | held → released; reconciliation record | RELEASE(line) | `release:{lineId}:{gen}` |
| Reconciliation window expiry | pending_reconciliation → released; message → failed_unreconciled; reconciliation case | RELEASE(line) | `release:{lineId}:{gen}` |
| Provider category change (TPL-008) | see §4.3 (eager, batched, campaign held) | per-batch aggregate RELEASE + RESERVE | `reprice:{reservationId}:{gen}:{firstRecipientId}:{lastRecipientId}` |
| Late billable event after release | line stays released | SETTLE(p, line = 0) | `settle:{messageId}` (same key: at most once) |
| Provider-confirmed non-billability after settle | settled → reversed | SETTLEMENT_REVERSAL(p) | `reverse:{messageId}` |
| Campaign completed/cancelled | remaining never-submitted lines → released (batched) | RELEASE per line | `release:{lineId}:{gen}` |

The campaign moves to `financially_closed` when `reservation.openLineCount = 0` (checked after every line-closing batch).

### 5.1 Batched settlement (NFR-022, FS-49)

1. The status processor marks `message.billing.settlementState = pending` (conditional on `none`) with the provider-reported category, then adds a `settle-wallet` job using BullMQ **deduplication with a short TTL** (default 3 s) keyed by wallet, not a fixed `jobId` (a fixed ID would be ignored while a job with that ID is active or retained after completion, stranding new work).
2. The settlement worker takes a MongoDB lease on the wallet (`settlementLeaseUntil`, conditional update) so only one settlement loop per wallet runs at a time; a job that cannot get the lease exits (the lease holder will see its messages).
3. Loop: load up to `SETTLEMENT_BATCH_SIZE` pending messages (default **150**, i.e. ≈ 450 document writes: message + recipient line + ledger entry each, within the ≤ 500-write rule; larger only on dedicated tiers) for the wallet; compute each final price from the message's snapshot version and provider category; in **one transaction**: conditional update of each message `settlementState: pending → settled`, line update, ledger SETTLE entries (unique keys), reservation counters, a single wallet update. Repeat until no pending messages remain.
4. Lease: 60 s, renewed after every committed batch. Before releasing the lease the worker re-queries for pending messages and, if any, simply continues the loop in-process. After releasing it, a final re-query that finds pending messages re-adds a job with a delay ≥ the deduplication TTL (3 s), so the add cannot be dropped by the deduplication window (closes the race with messages marked pending during the final query, RC-05).
5. A **pending-settlement sweeper** runs every minute on the partial index `{billing.settlementState: pending}` and re-adds jobs for wallets with pending messages older than 1 minute (safety net for lost jobs or Redis loss).
6. A transient conflict (e.g. a concurrent recharge bumps the wallet version) retries the batch (bounded, max 5). A duplicate key on `settle:{messageId}` means that message was already settled; it is skipped by rebuilding the batch without it.

At 150 per batch a 10,000-message campaign needs about 67 transactions, within the NFR-022 budget (10 min) on a dedicated tier; Atlas Free (100 ops/s) is too slow for this and is not used for performance validation.

Releases from the campaign runner (exclusions) are batched the same way per runner job (≤ 50 per transaction).

## 6. Payments (Razorpay test mode only, D-007)

### 6.1 Recharge (BILL-011/012, FS-03/04/44/45)

1. `POST /api/app/billing/recharges {creditAmountPaise, clientRequestKey}` (owner/billing_manager, Zod-validated, BR-013 limits). The server computes `taxAmountPaise` from configuration (`billing.gst.rateBps`, **PLACEHOLDER, NEEDS LEGAL REVIEW**; rounding half-up on the tax amount, provisional) and `totalPaise`, inserts `payment_orders (created)` (unique `{organizationId, clientRequestKey}`), then creates the Razorpay order with `receipt = paymentOrderId` and `notes.organizationId` (never trusted later, only used for reconciliation). Order-create timeout → retryable error; the same `clientRequestKey` reuses the existing local order; orphan provider orders are reconciled (FS-44).
2. The browser opens Razorpay Checkout. Card/UPI data never reaches us (BILL-027).
3. **Credit triggers (first one wins):**
   - Webhook `payment.captured` / `order.paid`: raw-body signature verified, persisted with dedup key = event ID, processed asynchronously.
   - Checkout callback: signature verified as a **hint**, then the server fetches the payment from the Razorpay API and acts only on what the API returns.
   - Sweeper (every 5 min): orders in `created/attempted/expired` younger than 7 days with no credit are fetched from the API.
4. **Credit transaction (T6):** require payment `status = captured`, `amount = order.totalPaise`, `currency = INR`, order ↔ org mapping from our database (not from payload notes); upsert `payments` (unique provider payment ID); order `→ paid → credited` conditional; post `RECHARGE_CREDIT(creditAmountPaise)` with key `recharge:{paymentOrderId}` (one credit per order, BILL-012) and the outstanding rule; audit; outbox notification. A second captured payment on a credited order → reconciliation case + refund workflow.
5. Mismatch (amount, currency, unknown order) → no credit, reconciliation case, alert (FS-04).
6. Authorized-not-captured payments: the system relies on Razorpay auto-capture configured on the account; the sweeper captures a matching authorized payment via the API if auto-capture is not in effect [VERIFY, see PROVIDER_FACTS].

### 6.2 Subscription payments

Approach decided in ADR-009 (Orders per billing period vs Razorpay Subscriptions API). Either way, activation happens only after verified capture with the same rules as 6.1, subscription money never touches the wallet (BILL-004), and SM-004 transitions are driven by a daily renewal job plus payment events.

### 6.3 Refunds (BILL-019) and disputes (BILL-021)

Implemented exactly as the SRS rules. Key mechanics:
- Approval transaction (T7): conditional `A ≥ R_wallet` and `O = 0`; `REFUND_HOLD`; `refunds (pending)` with `providerAmount = R + floor(tax × R / credit)`; payment `→ refund_pending`. The provider refund call is made **after** commit by a worker using an idempotency reference (`refund:{refundId}` in notes/receipt [VERIFY Razorpay refund idempotency]).
- `refund.processed` → `REFUND_DEBIT`, payment → partially_refunded/refunded; `refund.failed` → `REFUND_HOLD_RELEASE`, payment → prior state.
- A refund event with no local refund (dashboard refund) of provider amount `x` → external `REFUND_DEBIT` of the **credit portion** `ceil(x × creditAmount ÷ totalAmount)` (the inverse of the BILL-019 split; the tax portion is recorded on the reconciliation case, NEEDS LEGAL REVIEW) + reconciliation case.
- Disputes per SRS BILL-021, keyed by provider dispute ID, with credit-portion holds; subscription-payment disputes only change subscription state.

## 7. Adjustments (BILL-020, U-06)

`adjustment_requests` with reason, ticket and re-auth. Above the threshold (default ₹10,000, proposal) a second, different super admin must approve; while only one super admin exists the single approval is allowed but flagged in the audit (U-06 default). Applied as `ADJUSTMENT_CREDIT` / `ADJUSTMENT_DEBIT` with key `adjust:{requestId}`.

## 7a. Wallet on cancellation or deletion (BILL-028)

- Subscription `cancelled` or org `pending_deletion` sets `wallet.reservationsBlocked = true` (checked by every reserve operation) in the same transaction as the state change.
- Open lines close normally through §5 (settlement, release, deadlines); running campaigns are cancelled (deletion) or allowed to finish until period end (cancellation), per SM-001/SM-004.
- Org deletion is refused while `O > 0`, any dispute is open, or any reservation is open.
- The remaining A is then refunded via the BILL-019 workflow or forfeited per policy U-04 (NEEDS LEGAL REVIEW); forfeiture is an `ADJUSTMENT_DEBIT` with reason `forfeit_on_closure`, approved by a super admin.

## 8. Low-balance alerts (BILL-017)

Every money transaction that lowers A below the org threshold (default ₹200, D-027) while `lowBalanceState = normal` sets `alerted` and writes an outbox notification; any transaction that raises A above the threshold resets it to `normal`. One alert per crossing.

## 9. Reconciliation (BILL-024)

| Job | Schedule | Check | On mismatch |
|---|---|---|---|
| R-a Payments | Daily + on demand | Every captured payment (API listing for the period [VERIFY API]) has exactly one credit or an open case | Case |
| R-b Settlements | Hourly | Every message with a billable event has exactly one SETTLE; no SETTLE without a billable event | Case |
| R-c Wallet invariants | Daily per wallet, incremental via `wallet_checkpoints {walletId, seq, sums}` | I1–I3 and I5–I6 | Case + alert (Critical) + optional send freeze for that wallet (config) |
| R-d Provider cost | When provider cost reports are available [VERIFY availability] | Settlements vs provider billing | Case |
| Window expiry | Hourly | Lines `pending_reconciliation` past deadline | Release + case |
| Sweeper | Every 5 min | Uncredited orders | Credit or case |

## 10. Failure analysis (selected)

| Failure | Outcome | Why it is safe |
|---|---|---|
| Crash between launch lock and T2 | Lock remains; cleanup job clears stale `launchAttemptId` after 10 min | No money moved before T2 commits |
| Crash after provider accepted a message, before `providerMessageId` saved | Message → unknown on recovery (dispatch.attemptAt set, no ID); line → pending_reconciliation | Never resent (MSG-005); status webhooks are correlated through the echoed callback data = our message ID [VERIFY], so the message is billed normally; if not echoed, fallback correlation or a reconciliation case (LLD §8) |
| Duplicate/concurrent payment webhooks + callback + sweeper | One `RECHARGE_CREDIT` | Unique key `recharge:{paymentOrderId}` + payment ID uniqueness |
| Settlement batch replayed (DLQ replay) | No-op for applied messages | Conditional `pending → settled` + unique `settle:{messageId}` |
| Mongo primary failover mid-transaction | Transaction aborted and retried | Transactions are atomic; retry on transient labels |
| Redis loss | Pending work rediscovered from outbox, pending settlements (`settlementState: pending`), recipients `pending` | Redis is only a delivery mechanism |

## 11. Billing modes and the Meta partner model (Gate 2 decision G2-1)

Verified on 02-12-2026 (PROVIDER_FACTS M15): only a **Solution Partner** (or a Tech Provider working with one) can carry clients on a credit line and invoice them for Meta usage. A plain **Tech Provider** cannot: each client adds its own payment method and Meta bills the client directly.

The design supports both without schema changes, selected per org by `billingMode`:

| Mode | Who pays Meta | What the wallet charges per message | Pricing version content | Prerequisite |
|---|---|---|---|---|
| `managed` (D-004 target) | Spectra (via its own or a partner's credit line) | Provider cost + markup | `providerCostMicroPaise` from the official rate card + markup | PG-1 (Solution Partner path) |
| `direct` (fallback) | The client, directly to Meta | Platform usage fee only (markup component), or nothing | `providerCostMicroPaise = 0`, markup = platform fee | None beyond Tech Provider onboarding; business decision needed |

In `direct` mode the wallet, reservations and settlements work exactly the same with a smaller per-message price; reports label the amount "platform fee" and never present Meta's charges as ours. Choosing between these modes (or a commercial plan without per-message fees) is a **business decision for the project owner** and remains part of blocker B2.

Margin note: Meta applies monthly volume tiers to utility and authentication messages per portfolio and market (M17). Tenant prices come from our pricing version, so provider cost can differ from the snapshot; reconciliation R-d reports the margin, and pricing versions are updated at Meta's quarterly change dates (next 01-01-2027).

## 12. Verification plan (maps to TEST-003, TEST-004, NFR-022)

- Property tests: posting engine (I1–I3) over random op sequences; pricing (no float, single rounding, monotonic in markup).
- Concurrency tests on a real replica set (`mongodb-memory-server` replica set): 50+ parallel reservations against one wallet (BR-001); parallel duplicate payment events (BILL-012); settlement batches racing recharges.
- Fault injection: kill the worker at each step of launch, dispatch and settlement; assert invariants and no duplicate submissions.
- TEST-004 exhaustive payment matrix; TEST-003 pairwise campaign matrix.
- Coverage ≥ 90% for `billing` and `billing-math` (NFR-017).

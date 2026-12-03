# Phase 2 — Independent Architecture Review Record

| Field | Value |
|---|---|
| Date | 02-12-2026 |
| Reviewer | Independent general-purpose subagent (read-only; did not author the documents) |
| Scope | All `docs/architecture/*` documents and ADRs against SRS (selected sections read in full: §2.2, §3.9, §3.16, §4/§4.1, §5, §8, §9, §10 plus selected rows), PERMISSION_MATRIX and decisions. `openapi.yaml` only partially read (grep of money/idempotency parts) |
| Lenses | A billing & financial integrity · B tenant isolation, security & privacy · C reliability & scale · D consistency & completeness |
| Verdict | "Ready for Gate 2 after fixes": core ledger and recharge design sound; AR-01…AR-05 real defects fixable in documents without architectural change |
| Findings | 20 (0 Critical, 5 High, 1 Medium-High, 9 Medium, 5 Low) |
| Disposition | All 20 accepted and applied by the author on 02-12-2026 (below) |
| Re-review of fixes | **EXECUTED 02-12-2026** (after Gate 2 approval) by another independent subagent: 15 FIXED, 3 PARTIAL (AR-02, AR-09, AR-19), 2 fixed with gaps (AR-04, AR-10); 8 new findings RC-01…RC-08 (2 High), all applied as CR-004 (below). The CR-004 edits themselves have not been re-checked |

## Reviewer confirmed as sound
Every SRS §5 posting-table row satisfies E = ΔA + ΔR + ΔH − ΔO; recharge single-credit across webhook/callback/sweeper; launch lock + committed attempt + atomic activation (no partial launch); late settlement keyed per message; refund/dispute credit-portion formulas; provider facts reflected correctly; ADRs justified; money never in Redis; STRIDE covers all §2.2 boundaries.

## Findings and dispositions

| ID | Lens | Sev | Finding (summary) | Resolution |
|---|---|---|---|---|
| AR-01 | A/D | High | Runner treated campaign-level guard failures (subscription, template, number, outstanding…) as recipient exclusions, releasing all remaining lines | LLD §8: two guard classes; campaign-level blockers pause the campaign with lines held; SEQUENCES S2; BILLING §5 table |
| AR-02 | A | High | TPL-008 re-pricing "in one transaction" unsafe at 10k lines; aggregate key conflicted with per-line keys; I5 broken | BILLING §4.3 generation-based re-pricing (pre-materialize, one aggregate transaction, lazy promotion, keys include generation); SRS TPL-008 clarified (CR-003) |
| AR-03 | A/C | High | Fixed BullMQ jobId for settlement could strand pending settlements | BILLING §5.1: dedup with TTL, re-check after lease release, 1-minute pending-settlement sweeper; LLD §7.2 |
| AR-04 | B | High | PRIV-006 erasure propagation not designed for many stores; tombstones lacked BSUIDs | DATA_MODEL §7 per-store propagation table, locators (`contactRefs`, `contactRef`), BSUID hashes in tombstones, verification test |
| AR-05 | A/C | High | Crash after provider acceptance → uncorrelatable statuses (Meta bills, tenant never charged); no lease fencing | LLD §8: callback data = message ID [VERIFY], parked-event correlation, fallback + reconciliation case; `dispatchLeaseId` fencing; BILLING §10 |
| AR-06 | C | Med-High | Sequential sends ≈ 5 msg/s → 10k in ~33 min vs NFR-007 10 min | LLD §7.3: up to k parallel batch jobs per campaign + intra-batch concurrency 8; throughput math (~4.2 min on mock) |
| AR-07 | A/D | Medium | Billable trigger ambiguous (`pricing` also on `sent`) | BILLING §5 + SRS BILL-014: bill only from delivered/read with `billable = true` (CR-003) |
| AR-08 | A | Medium | Reservation counters inconsistent; pending reconciliation and SETTLE residual undefined | BILLING §2 I5/I6 exact definitions; DATA_MODEL `reservations` fields |
| AR-09 | C | Medium | 500-message settlement batch ≈ 1,500 writes | Default batch 150 (configurable); DATA_MODEL T5 and rule; HLD §9 |
| AR-10 | B | Medium | Tenant guard gaps (native driver, sub-pipelines, populate, non-equality filters, mixed collections, crossTenant gating) | LLD §3 rewritten (AsyncLocalStorage equality check, sub-pipeline rules, populate disabled, guarded native wrapper, `scope` on mixed collections, crossTenant gated by actor) |
| AR-11 | D | Medium | No fields/indexes for 72 h and 30-day deadlines | `line.deadlineAt`, `billing.deliveryDeadlineAt`, partial indexes |
| AR-12 | B/D | Medium | BSUID only partly designed | `recipient {phoneE164?, bsuid?, portfolioId}` on recipients and messages; guard for auth templates |
| AR-13 | A | Medium | External (dashboard) refund would debit the tax portion | BILLING §6.3 + SRS BILL-019 credit-portion conversion (CR-003) |
| AR-14 | B | Medium | Break-glass had no grant model | LLD §4 + DATA_MODEL `break_glass_grants` (scope, TTL, audit, owner notification) |
| AR-15 | D | Medium | No design home for BILL-028, SEC-012, CAM-017 job, user_preferences, billingMode field | BILLING §7a; LLD §8 (caps as campaign blocker), §7.2 scheduled jobs, §10 user_preferences; DATA_MODEL `organizations.billingMode`, `sendingLimits` |
| AR-16 | B | Low | Status events resolved via number mapping could hit a new owner org | LLD §10: statuses resolved via providerMessageId → message.organizationId |
| AR-17 | D | Low | Contradictory "scheduled with a reservation" clause | Removed (BILLING §4.1, DATA_MODEL T2) |
| AR-18 | C | Low | Launch materialization inside the HTTP request | Launch returns 202; `campaign-launch` job (BILLING §4.1, LLD §7.2, SEQUENCES S2) |
| AR-19 | D | Low | Editorial inconsistencies (SM-009 refs, 512 MB VERIFY, prevHash vs digests, field names, routes, CR-002 record) | Fixed across HLD, DATA_MODEL, LLD, SEQUENCES, API_DESIGN, GATE1_DECISIONS |
| AR-20 | C | Low | Upstash quota could be exhausted by polling and re-dispatch | ADR-006 option 1 tuning (only needed queues, no re-dispatch while the job exists) |

## Re-check of fixes (02-12-2026) and change CR-004

Verdict: "15 of 20 are fixed. AR-02, AR-09 and AR-19 are partial, and AR-04 and AR-10 are fixed but have gaps (RC-06, RC-04). RC-01 and RC-02 are real money-integrity holes in re-pricing and must be fixed in the documents."

| ID | Sev | Finding | Resolution (CR-004) |
|---|---|---|---|
| RC-01 | High | Lazy re-pricing let in-flight or post-resume claims spend lines that were already counted at new prices (R ≠ Σ held) | BILLING §4.3 rewritten: campaign held (`repricing` flag blocks claims; wait for live leases), eager per-batch re-pricing with line updates and ledger in the same transaction |
| RC-02 | High | Unpromoted lines released or re-priced at old amounts by cancel, auto-cancel, second re-pricing and reconciliation | Eager re-pricing: stored line amount is always current; no `next` field |
| RC-03 | Medium | I5 closed zero-amount reservations on creation | I5 restated (`openLineCount = 0 ⇔ closed`) |
| RC-04 | Medium | Tenant guard missed document middleware, `$merge`/`$out`/`$facet`, global lookups, broad `system` escape | LLD §3 extended; allow-listed global lookups and named system jobs |
| RC-05 | Low | Settlement re-add could be dropped by dedup TTL; lease unspecified | BILLING §5.1: 60 s lease renewed per batch, in-process loop, delayed re-add ≥ TTL (3 s) |
| RC-06 | Medium | Erasure gaps (run logs, caches, import reports, audit diffs, unprocessed webhooks, unmatched parked events); "immediate" vs async | DATA_MODEL §7 rows added; contactRefs at ingress/parking; SRS CRM-013 clarified (immediate in contact record and UI, full propagation within 24 h [PROVISIONAL]) |
| RC-07 | Low | Generation in message key orphaned queued messages | Message key = recipientId; queued message reused with refreshed snapshot |
| RC-08 | Low | SRS §5 point 4 said release per reservation remainder | SRS §5 point 4 and posting-table note aligned |
| AR-09/19 leftovers | Low | S2 "≤500"; HLD trace "SM-001…008"; S2 claim-before-blocker order | Fixed |
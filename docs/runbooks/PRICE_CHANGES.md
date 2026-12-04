# Runbook: Message Price Changes (D-066)

| Field | Value |
|---|---|
| Owner | Platform administrators (billing). CONFIRM WITH CLIENT who signs off on price changes |
| Applies to | Every pricing version that replaces live pricing (global, plan or organization scope) |
| Status | Implemented in 6a follow-up; customer-facing wording NEEDS LEGAL REVIEW (contract terms on price changes) |

## 1. Standard change (at least 7 days' notice)

1. Copy the new rates from the **official** provider rate card into a draft (Admin → Pricing). Record the source URL and the date you retrieved it. Never estimate rates.
2. Choose an effective date and time (UTC) **at least `PRICE_CHANGE_NOTICE_DAYS` (default 7) days after the moment you verify**. The console refuses an earlier date and shows the earliest allowed time.
3. Verify the draft (re-authentication). Enter the **reason customers will see** (for example "Meta changed marketing rates for India on …").
4. The system then:
   - records the version (immutable) and the audit entry (`notice: standard`);
   - works out which organizations pay a different price (org > plan > global, the same rule billing uses);
   - sends each one's owners, admins and billing managers an in-app notice and an email, and shows a dashboard announcement. These include current and new prices per category and country, the effective time and the reason.
5. Nothing is billed retroactively. Messages already reserved keep the price stored on their line. Older versions stay on record.
6. **Scheduled campaigns** store the cost the user approved when scheduling. If the cost at start time is higher, the campaign pauses (`PRICE_INCREASED`) and the organization is told; resuming it approves the new cost.

## 2. Urgent exception (provider-imposed, less than the notice period)

Use only when the provider (Meta) imposes a change that cannot wait for the normal notice period, for example a rate increase announced with shorter notice than ours.

1. Keep the provider's announcement (URL, date) in the ticket.
2. Create the draft with the provider's effective date.
3. **A different administrator** verifies it and fills in **"Urgent exception: provider-imposed reason"**. The system refuses the exception from the person who created the draft (two-person rule).
4. Customers are notified immediately; the notice and the dashboard say "Urgent price change".
5. The audit entry records `notice: urgent_exception` and the reason. Review every urgent exception at the next monthly billing review.
6. Scheduled campaigns still pause if their cost rises (section 1, step 6).

## 3. Checks after a change

- Admin → Pricing shows the new version as verified with its effective date.
- The platform audit log shows `pricing.version_verified` with the notice type.
- Spot-check one affected organization: the dashboard announcement and the notification centre show the change.
- The first version ever verified (no live pricing yet) needs no notice; nobody's price changes.

## 4. References

- Code: `packages/core/src/billing/pricing.ts` (verification rules), `packages/core/src/billing/price-notice.ts` (who is affected, notices), `packages/core/src/campaigns/engine.ts` (`PRICE_INCREASED`).
- Tests: `billing.integration.test.ts` ("D-066 …"), `campaigns.integration.test.ts` ("D-066 …").

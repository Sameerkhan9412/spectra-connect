# Spectra Connect — Low-fidelity Wireframes

| Field | Value |
|---|---|
| Version | 0.1 (Phase 3 draft for approval) |
| Date | 02-12-2026 |
| Purpose | Layout and content hierarchy for key screens. Not visual design; spacing and colours follow DESIGN_SYSTEM. Sample data is synthetic |

Legend: `[Button]` · `(•)` radio · `[x]` checkbox · `▾` select · `▓▓▓░░` progress · `⚠` warning badge · `ⓘ` info popover

## W1. App shell + Overview (desktop, owner)

```
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ ≡ {brandName}   Acme Retail ▾        🔍 Search contacts & conversations   🔔  ₹4,210.50  AK ▾ │
├──────────────────────────────────────────────────────────────────────────────────────┤
│ ⓘ Test mode: messages go to the WhatsApp simulator. No real messages or payments.     │
├────────────┬─────────────────────────────────────────────────────────────────────────┤
│ Overview   │ Overview                                   Period: [Last 7 days ▾]  IST │
│ Inbox    3 │ ┌────────┬──────────┬────────┬────────┬──────────────────┬──────────────┐ │
│ Contacts   │ │ Sent   │Delivered │ Read   │ Failed │ Outcome unknown ⚠│ Spend        │ │
│ Templates  │ │ 12,480 │ 11,902   │ 8,115  │ 214    │ 12               │ ₹9,842.00    │ │
│ Campaigns  │ └────────┴──────────┴────────┴────────┴──────────────────┴──────────────┘ │
│ Media      │ ┌ Wallet ───────────────────────┐ ┌ WhatsApp number ─────────────────────┐ │
│ Reports    │ │ Available      ₹4,210.50      │ │ +91 98xxx xx210 · Connected          │ │
│ Billing    │ │ Reserved       ₹1,320.00 ⓘ    │ │ Quality: High · Limit: 10K/24 h ⓘ    │ │
│ Settings   │ │ [Recharge]                    │ │ [View details]                       │ │
│            │ └───────────────────────────────┘ └──────────────────────────────────────┘ │
│            │ Active campaigns                                                         │
│            │  Diwali offer   Sending  ▓▓▓▓▓▓░░░░ 6,120/10,000   [View]                │
│            │  Restock alert  Scheduled 05-12-2026 10:00 IST          [View]           │
│            │ ┌ Setup checklist (4/6) ───────────────────────────────────────────────┐ │
│            │ │ ✓ Email verified ✓ MFA ✓ Organization ✓ Subscription ○ Template ○ Campaign │ │
│            │ └──────────────────────────────────────────────────────────────────────┘ │
└────────────┴─────────────────────────────────────────────────────────────────────────┘
```

## W2. Shared inbox (desktop, support agent)

```
┌───────────────────────────┬──────────────────────────────────────────┬────────────────────┐
│ Inbox                     │ Asha Verma  +91 99xxx xx123 [Assign to me]│ Contact          │
│ [Open ▾] [Assigned to me ▾]│ Window open · 3 h 12 m left    [Resolve]│ Asha Verma         │
│ 🔍 Search                 │──────────────────────────────────────────│ Consent            │
│ ● Asha Verma        2m  2 │             Today                        │  Marketing  ✓ in   │
│   "Is the blue one in..." │  ┌──────────────────────────┐            │  Utility    ✓ in   │
│   Window 3h · You         │  │ Is the blue one in stock?│ 10:02      │  Auth       – unknown│
│ ○ Rahul K           15m   │  └──────────────────────────┘            │ Tags: vip, mumbai  │
│   "Thanks!" · Unassigned  │        ┌───────────────────────────────┐ │ [Add tag]          │
│ ○ +91 98xxx xx456   1h    │
│   ⚠ Last message failed   │        │ Yes! Size M and L available.  │ │ Notes              │
│   Window closed · Priya   │        │ 10:04 · Read ✓✓               │ │ ┌────────────────┐ │
│                           │        └───────────────────────────────┘ │ │ Prefers COD    │ │
│                           │  ┌ Internal note — not sent ───────────┐ │ │ — Priya, 09:50 │ │
│                           │  │ Check stock with warehouse          │ │ └────────────────┘ │
│                           │  └─────────────────────────────────────┘ │ [Record opt-out]   │
│                           │──────────────────────────────────────────│                    │
│ [Load more]               │ (•) Reply ( ) Internal note              │                    │
│                           │ [📎] [/ Quick replies] Type a message…   │                    │
│                           │ Up to ₹0.xx from credits (often free)    │                    │
│                           │                                  [Send]  │                    │
└───────────────────────────┴──────────────────────────────────────────┴────────────────────┘
Window closed variant (composer):
│ ⓘ The 24-hour window is closed. You can only send an approved template.   [Send template] │
Template picker (templates without consent for their category shown disabled with the reason, §4.1)
→ variables form + preview + "₹0.88 from credits · Available ₹4,210.50" → [Send]
Owner/admin variant of the header action: [Assign to… ▾]
```

## W3. Campaign wizard — Review & cost (step 4)

```
Campaigns / New campaign                                   Draft saved 10 s ago
 ① Setup ─ ② Audience ─ ③ Content ─ ❹ Review & cost ─ ⑤ Schedule
┌ Eligibility ──────────────────────────────────────────────┐ ┌ Cost estimate ───────────────────┐
│ Total selected                           3,050            │ │ 2,800 messages × ₹0.88           │
│ Eligible                                 2,800            │ │ Estimated cost     ₹2,464.00     │
│ Excluded                                   250  [Download]│ │ from credits                     │
│   No marketing consent                     140            │ │ Price list of 01-01-2027 ⓘ       │
│   Opted out                                 52            │ │ Available         ₹4,210.50      │
│   Suppressed                                18            │ │ After reservation ₹1,746.50      │
│   Missing variable {{1}} (no fallback)      25            │ │                                  │
│   Invalid number                            11            │ │ ⓘ The full estimate is reserved  │
│   Duplicate                                  4            │ │ at launch. Unused amounts are    │
└───────────────────────────────────────────────────────────┘ │ returned after sending.          │
                                                              └──────────────────────────────────┘
                                                  [Back]  [Continue to schedule]
Shortfall variant: "Available ₹1,200.00 · Short by ₹1,264.00" [Recharge]. Continue stays enabled; on the
Schedule step "Send now" is disabled ("Recharge or reduce the audience to send now"), while a scheduled start
or approval submission shows a warning that funds are reserved at the start time.
```

## W4. Campaign live view

```
Diwali offer                       Sending ●      [Pause]  [Cancel]
Started 02-12-2026 18:00 IST · Template: diwali_offer_v2 (Marketing) · +91 98xxx xx210
▓▓▓▓▓▓▓▓▓░░░░░░░ 6,120 of 9,750 eligible processed                Updated 3 s ago
Current state of each recipient (adds up to 10,000 in the snapshot):
┌──────────┬────────┬─────────────┬───────┬───────────┬───────┬────────┬──────────────────┐
│ Excluded │ Queued │ Accepted by │ Sent  │ Delivered │ Read  │ Failed │ Outcome unknown ⚠│
│          │        │ WhatsApp    │       │           │       │        │                  │
│ 250      │ 3,630  │ 140         │ 1,210 │ 2,680     │ 2,020 │ 62     │ 8                │
└──────────┴────────┴─────────────┴───────┴───────────┴───────┴────────┴──────────────────┘
┌ Money (9,750 eligible × ₹0.88) ─────────────────────────────────┐
│ Reserved at launch  ₹8,580.00   Charged so far  ₹4,136.00        │
│ Returned            ₹54.56      Still held      ₹4,389.44 ⓘ      │
└─────────────────────────────────────────────────────────────────┘
(Charged = 4,700 delivered/read × ₹0.88; returned = 62 failed × ₹0.88; held = the rest.)
Failures by reason: Not a WhatsApp number 41 · Number blocked the business 15 · Other 6   [Export CSV]
Paused variant banner: "⚠ Paused: subscription payment overdue. Reserved funds stay held. [Pay renewal]"
Completed variant: "Completed — settling charges (412 messages awaiting delivery confirmation)"
```

## W5. Contact import — Consent declaration (step 3)

```
Import contacts   ① Upload ─ ② Map columns ─ ❸ Consent ─ ④ Duplicates ─ ⑤ Preview
How did these contacts agree to receive WhatsApp messages from Acme Retail? (required)
 Source   [Website checkout form ▾]
 Scopes   [x] Utility (order updates)   [ ] Marketing (offers)   [ ] Authentication (codes)
 Date     [15-11-2026]  (or) (•) Use column: [consent_date ▾]
 Evidence note (optional) [Checkbox on checkout page v3_______________]
⚠ Contacts without valid consent are imported as "Consent unknown" and can't receive
  business-initiated templates until consent is recorded.
                                                               [Back]  [Continue]
```

## W6. Template editor

```
Templates / New template                                              [Save draft] [Submit for review]
┌ Details ─────────────────────────────────────┐ ┌ Preview ───────────────────────┐
│ Name      [order_shipped__________]          │ │ ┌───────────────────────────┐ │
│ Category  [Utility ▾] ⓘ WhatsApp may         │ │ │ [image]                   │ │
│           reassign the category.             │ │ │ Hi Asha, your order       │ │
│ Language  [English (en) ▾]                   │ │ │ #4512 has shipped. Track: │ │
│ Header    (•) None ( ) Text ( ) Image ( ) …  │ │ │ acme.in/t/4512            │ │
│ Body      [Hi {{1}}, your order #{{2}} has…] │ │ │ Acme Retail               │ │
│           312 / 1,024   [+ Variable]         │ │ │ [Track order]             │ │
│ Samples   {{1}} [Asha]  {{2}} [4512]         │ │ └───────────────────────────┘ │
│ Footer    [Acme Retail]   11 / 60            │ │ Text version for screen readers│
│ Buttons   [+ Quick reply] [+ URL] [+ Phone]  │ │ in accessible description      │
└──────────────────────────────────────────────┘ └────────────────────────────────┘
Limits loaded from provider configuration (source + date shown in ⓘ)
```

## W7. Wallet and recharge

```
Billing / Wallet                                                      [Recharge]
┌ Available ┐ ┌ Reserved for sending ┐ ┌ On hold ┐            (Amount owed shown only if > 0:
│ ₹4,210.50 │ │ ₹1,320.00 ⓘ          │ │ ₹0.00 ⓘ │             red banner "Sending paused until ₹x is cleared")
└───────────┘ └──────────────────────┘ └─────────┘
Low-balance alert at [₹200.00]  [Save]
Recent activity                                                         [View ledger]
 02-12-2026 18:00  Reserved for "Diwali offer"        −₹8,800.00 → ₹… 
 02-12-2026 17:40  Recharge (pay_xxx)                 +₹10,000.00

Recharge
 Amount [₹ 5,000 ]  [₹500] [₹1,000] [₹5,000]     Minimum ₹500
 Credit            ₹5,000.00
 GST (rate: PLACEHOLDER, pending tax review)  ₹x,xxx.xx
 Total payable     ₹x,xxx.xx
                                        [Pay ₹x,xxx.xx]  (opens Razorpay Checkout · Test mode)
Result: "Payment received — crediting your wallet…" → "₹5,000.00 credited" / "We're confirming your payment.
You don't need to pay again." (never shows success before the credit is confirmed)
```

## W8. Team — invite (admin view)

```
Settings / Team                                                   [Invite member]
 Name          Email               Role          Status     MFA   Last active
 Anil K        anil@acme.in        Owner         Active     On    now
 Priya S       priya@acme.in       Support agent Active     Off   2 h ago     [⋯]
Invite member (dialog)
 Email [__________________]
 Role  [Marketer ▾]   options for admins: Marketer, Support agent
       ⓘ Only owners can add admins, billing managers and developers.
                                                    [Cancel] [Send invitation]
```

## W9. Platform admin — pricing version editor

```
Platform admin ▸ Pricing ▸ New version                        (dark admin frame, 30-min idle timeout)
Scope [Global ▾]   Effective from [01-01-2027 00:00 IST]   Status: Draft
Source URL [https://developers.facebook.com/docs/whatsapp/pricing ...]  Retrieved on [02-12-2026]
Markup (•) Percentage [15.00 %]  ( ) Fixed [₹ __]
 Category        Market   Source cur.  Source amount   FX rate   Provider cost (paise)  Tenant price
 Marketing       IN       INR          …               1.0000    …                      ₹… 
 Utility         IN       INR          …               1.0000    …                      ₹…
 Authentication  IN       INR          …               1.0000    …                      ₹…
 (values entered by admin from the official rate card; none prefilled — D-006)
⚠ Below-cost rows require a reason.
                                       [Save draft]  [Verify & activate…] (re-auth, audited)
```

## W10. Mobile inbox (360 px)

```
┌──────────────────────────┐   ┌──────────────────────────┐
│ ≡  Inbox          🔔  AK │   │ ← Asha Verma         ⋯  │
│ [Open ▾] [Mine ▾]  🔍    │   │ Window open · 3 h left   │
│ ● Asha Verma   2m    2   │   │  Is the blue one in      │
│   Is the blue one in...  │   │  stock?          10:02   │
│ ○ Rahul K      15m       │   │      Yes! Size M and L   │
│   Thanks!                │   │      available.          │
│ ○ +91 98xxx 1h           │   │      10:04 · Read ✓✓     │
│   ⚠ Last message failed  │   │ (•) Reply ( ) Note       │
└──────────────────────────┘   │ [📎] Type a message [➤] │
                               │ Up to ₹0.xx from credits │
                               └──────────────────────────┘
Contact panel opens as a bottom sheet from "⋯". Window closed → composer shows the reason and [Send template].
Non-success message states always show text (e.g. "10:04 · Outcome unknown").
```

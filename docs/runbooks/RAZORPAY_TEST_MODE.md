# Razorpay test mode: owner setup and checks (Phase 6d)

| Field | Value |
|---|---|
| Decision | D-076 (test mode only, no tunnel, owner-entered keys, free account) |
| Money | None. Test mode never moves real money. **Never use live keys (`rzp_live_`)**; the app and the checks refuse them |
| Credentials | Entered by you directly in the git-ignored `.env.local`. Never paste them into the chat, an issue or a commit |

## 1. Get test keys (about 5 minutes)

1. Sign in to, or sign up for, the Razorpay Dashboard at `https://dashboard.razorpay.com`. Test mode is free and needs no KYC or bank details to start [VERIFY on sign-up: if Razorpay asks for KYC or a payment method before showing test keys, stop and tell me].
2. Switch the dashboard to **Test Mode** (the mode toggle in the top bar).
3. Go to **Account & Settings → API Keys** (some layouts call it Settings → API Keys) and **Generate Test Key**.
4. Razorpay shows a **Key ID** (starts with `rzp_test_`) and a **Key Secret** once. Keep the window open for step 2.
5. **Do not** add a webhook in the dashboard. We have no public tunnel (P6-3), so the app checks payments and refunds by asking Razorpay instead.

## 2. Put them in `.env.local`

Open `.env.local` in the repository root (VS Code) and add or replace these lines:

```
PAYMENTS_PROVIDER=razorpay-test
RAZORPAY_KEY_ID=<your rzp_test_ key id>
RAZORPAY_KEY_SECRET=<your test key secret>
```

The app also needs `PAYMENTS_WEBHOOK_SECRET` (16+ characters). No webhook is configured, so any random value works. This PowerShell command adds one without showing it:

```powershell
$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); Add-Content .env.local ("PAYMENTS_WEBHOOK_SECRET=" + [Convert]::ToBase64String($b))
```

Save the file, then tell me "keys saved". Do not send the values.

## 3. What I run next (no secrets printed)

| Check | Command | What it does |
|---|---|---|
| Key check | `pnpm --filter @spectra/payments check:razorpay` | Refuses live keys; one read-only API call; prints PASS/FAIL only |
| Adapter suite | `pnpm test:razorpay` | Creates a ₹1 **test** order, reads it back, checks error handling for unknown payments and a wrong secret |
| Checkout session | `pnpm dev`, then a payment in the browser (by you, or driven by Claude in a headless browser) | See section 4 |
| Reconciliation (read-only) | `pnpm --filter @spectra/worker reconcile:razorpay -- <owner email>` | Compares our records with Razorpay's; see `PAYMENT_RECONCILIATION.md` |

## 4. Checkout session (you, in the browser, about 10 minutes)

1. I start the app locally. You sign up or sign in at `http://localhost:3000` (synthetic details are fine).
2. **Recharge** the wallet (minimum ₹500; total ₹590 with provisional GST). Razorpay's test checkout opens. It first asks for a mobile number: use a dummy such as `9000090000` (test mode sends nothing).
3. Choose **Cards** and use the test card `4100 2800 0000 1007`, any future expiry, any CVV. Choose "Maybe later" for saving the card. Razorpay's demo bank page opens: click **Success**.
   - Observed 05-12-2026: the checkout offered UPI as a **QR code only**, with no field for a UPI ID, so `success@razorpay` / `failure@razorpay` could not be used. Cards with the demo bank page cover both outcomes.
4. The page should say the recharge was credited within a few seconds. I then check the wallet, ledger and Razorpay's record match.
5. Then one more payment, clicking **Failure** on the demo bank page: it must **not** credit anything. Razorpay shows "Payment could not be completed" and offers a retry; close it.
6. Refund: request a partial refund in the app; I approve it as platform admin; the refund sweeper finishes it from Razorpay's record within a few minutes.
7. If the browser console shows "Refused to load/frame/connect" for a Razorpay address, tell me the address only (no other page content). I add it to the content security policy allow-list.

### Results of the 6d session (05-12-2026)

Run by Claude in a headless browser with two synthetic accounts, at the owner's request. Card payment credited once; failed payment not credited; an order our app had already expired was paid directly at Razorpay and credited once by the sweeper (no webhook, no browser confirmation); a ₹100 wallet refund (₹118 at Razorpay) finished through the refund sweeper; no CSP violations. Details: `PAYMENT_RECONCILIATION.md` §4 and `project-management/PHASE6D_REPORT.md`.

Synthetic accounts used for a session are deactivated afterwards: organizations suspended in the admin console, platform-admin rights revoked (`admin:grant --revoke`), sign-in credentials, two-factor secrets and sessions removed. User, organization, ledger and audit records are kept.

## 5. Afterwards

- Setting `PAYMENTS_PROVIDER=mock` again is optional (test mode costs nothing). While on mock, the sweepers leave Razorpay orders and refunds alone (6d-B07); they resume when Razorpay is configured again. Switching back after more than 7 days means Razorpay orders from before are no longer checked (R53).
- You can delete or regenerate the test key in the dashboard at any time. Razorpay calls then fail with an authentication error until `.env.local` holds a valid test key; `check:razorpay` shows which.
- Never put keys in `.env.example` (tracked by git) or in the conversation. If a key is exposed, regenerate it in the dashboard and update `.env.local`.

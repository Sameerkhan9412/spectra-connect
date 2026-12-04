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
| Checkout session (with you) | `pnpm dev`, then you pay in the browser | See section 4 |

## 4. Checkout session (you, in the browser, about 10 minutes)

1. I start the app locally. You sign up or sign in at `http://localhost:3000` (synthetic details are fine).
2. **Recharge** the wallet with a small amount. Razorpay's test checkout opens.
3. Pay with **UPI** `success@razorpay` (or the test card `4100 2800 0000 1007`, any future expiry, any CVV). Razorpay's documented test values: verified 04-12-2026.
4. The page should say the recharge was credited within a few seconds. I then check the wallet, ledger and Razorpay's record match.
5. Then one more payment with `failure@razorpay`: it must **not** credit anything.
6. Refund: request a partial refund in the app; I approve it as platform admin; the refund sweeper finishes it from Razorpay's record within a few minutes.
7. If the browser console shows "Refused to load/frame/connect" for a Razorpay address, tell me the address only (no other page content). I add it to the content security policy allow-list.

## 5. Afterwards

- Set `PAYMENTS_PROVIDER=mock` again when you are not testing payments (optional; test mode costs nothing).
- You can delete the test key in the dashboard at any time. The app then falls back to refusing Razorpay calls.

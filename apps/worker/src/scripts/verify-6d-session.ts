/**
 * Payment reconciliation evidence for one organization (Phase 6d; runbook
 * docs/runbooks/PAYMENT_RECONCILIATION.md). Compares our wallet, ledger, orders, payments and
 * refunds with Razorpay's own records, in TEST MODE only.
 *
 *   pnpm --filter @spectra/worker reconcile:razorpay -- <owner email> [--db-only]
 *
 * Strictly read-only:
 * - Razorpay: every request goes through a fetch wrapper that refuses anything but GET, so it can
 *   never create an order, capture a payment or start a refund.
 * - MongoDB: only `find`/`findOne`; nothing is written, indexes are not built, and no application
 *   service (which could post to the ledger) is called.
 * Refuses: APP_ENV production/staging, any provider other than razorpay-test, a non-test key, and
 * a test or system database. Prints paise amounts, statuses and provider IDs only: never keys,
 * connection strings, emails or personal data. `--db-only` skips Razorpay (for polling without
 * hitting its rate limit).
 */
import { checkMongoTarget, createDbConnection, redactUris } from '@spectra/database';
import { RazorpayProvider } from '@spectra/payments';
import type { Types } from 'mongoose';
import { loadLocalEnv } from '../../../../scripts/load-local-env.mjs';

const out = (s: string) => process.stdout.write(s + '\n');

/** Refuses any non-GET call to the payments provider (defence in depth for a read-only tool). */
export const getOnlyFetch: typeof fetch = (input, init) => {
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method !== 'GET') {
    return Promise.reject(new Error(`read-only tool: refused ${method} to the payments provider`));
  }
  return fetch(input, init);
};

/** Null when the environment is a safe test-mode setup; otherwise why it is refused. */
export function refuseUnsafeEnv(env: NodeJS.ProcessEnv): string | null {
  const appEnv = (env.APP_ENV ?? 'development').toLowerCase();
  if (appEnv === 'production' || appEnv === 'staging') return `APP_ENV=${appEnv} is not allowed`;
  if ((env.NODE_ENV ?? '').toLowerCase() === 'production')
    return 'NODE_ENV=production is not allowed';
  if (env.PAYMENTS_PROVIDER !== 'razorpay-test') return 'PAYMENTS_PROVIDER must be razorpay-test';
  if (!/^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID ?? '')) {
    return 'RAZORPAY_KEY_ID must be a test key (rzp_test_)';
  }
  if (!env.MONGODB_URI) return 'MONGODB_URI is not set';
  return null;
}

/** Development database names this tool accepts (e.g. spectra-saas, spectra_dev). */
export const DEV_DB = /^spectra[-_][A-Za-z0-9_-]+$/;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : '-');

async function main(): Promise<void> {
  loadLocalEnv();
  const args = process.argv.slice(2).filter((a) => a !== '--');
  const email = args.find((a) => a.includes('@'))?.toLowerCase();
  const dbOnly = args.includes('--db-only');
  const refused = refuseUnsafeEnv(process.env);
  if (!email || refused) {
    out(`NOT EXECUTED: ${refused ?? 'usage: reconcile:razorpay -- <owner email> [--db-only]'}`);
    process.exitCode = 2;
    return;
  }
  const uri = process.env.MONGODB_URI!;
  const target = checkMongoTarget(uri, 'dev'); // TLS rules; refuses a test or system database
  // 6d-S02: only a Spectra development database (never one named like production or staging).
  if (!DEV_DB.test(target.dbName) || /prod|stag|live/i.test(target.dbName)) {
    out('NOT EXECUTED: MONGODB_URI must name a Spectra development database');
    process.exitCode = 2;
    return;
  }
  const rzp = new RazorpayProvider({
    keyId: process.env.RAZORPAY_KEY_ID!,
    keySecret: process.env.RAZORPAY_KEY_SECRET ?? '',
    fetch: getOnlyFetch,
  });
  const conn = await createDbConnection(uri, {
    appName: 'spectra-reconcile-readonly',
    autoIndex: false,
  });
  try {
    const db = conn.db!;
    const user = await db.collection('user').findOne({ email });
    if (!user) throw new Error('user not found');
    const first = await db.collection('payment_orders').findOne({ createdBy: user._id.toString() });
    if (!first) throw new Error('no payment orders for this user');
    const org = first.organizationId as unknown;
    const w = await db.collection('wallets').findOne({ organizationId: org });
    out(
      `WALLET available=${String(w?.available)} reserved=${String(w?.reserved)} refundPending=${String(w?.refundPending)} dispute=${String(w?.dispute)} outstanding=${String(w?.outstanding)}`,
    );
    const ledger = await db
      .collection('wallet_ledger')
      .find({ organizationId: org })
      .sort({ seq: 1 })
      .toArray();
    for (const e of ledger) {
      const after = e.balancesAfter as { available?: unknown } | undefined;
      out(
        `LEDGER #${String(e.seq)} ${String(e.type)} amount=${String(e.amountPaise)} availableAfter=${String(after?.available)}`,
      );
    }
    const orders = await db
      .collection('payment_orders')
      .find({ organizationId: org })
      .sort({ _id: 1 })
      .toArray();
    for (const o of orders) {
      if (typeof o.providerOrderId !== 'string') {
        out(`ORDER (no provider order) ours: status=${String(o.status)}`);
        continue;
      }
      const ours = `status=${String(o.status)} total=${String(o.totalPaise)} credit=${String(o.creditAmountPaise)} expiresAt=${iso(o.expiresAt)} lastChecked=${iso(o.lastCheckedAt)}`;
      if (dbOnly) {
        out(`ORDER ${String(o.providerOrderId)} ours: ${ours}`);
      } else {
        const r = await rzp.fetchOrder(String(o.providerOrderId));
        out(
          `ORDER ${String(o.providerOrderId)} ours: ${ours} | razorpay: status=${r.status} amount=${String(r.amountPaise)} paid=${String(r.amountPaidPaise)}`,
        );
        await pause(400); // stay well under Razorpay's rate limit
        for (const p of await rzp.fetchOrderPayments(String(o.providerOrderId))) {
          out(
            `  RAZORPAY PAYMENT ${p.providerPaymentId} status=${p.status} amount=${String(p.amountPaise)}`,
          );
        }
        await pause(400);
      }
      for (const p of await db.collection('payments').find({ orderId: o._id }).toArray()) {
        out(
          `  OUR PAYMENT ${String(p.providerPaymentId)} status=${String(p.status)} amount=${String(p.amountPaise)} credited=${String(p.credited)} refunded=${String(p.refundedPaise)}`,
        );
      }
    }
    const refunds = await db
      .collection('refunds')
      .find({ organizationId: org })
      .sort({ _id: 1 })
      .toArray();
    for (const r of refunds) {
      const pay = await db.collection('payments').findOne({ _id: r.paymentId as Types.ObjectId });
      const theirs =
        !dbOnly && r.providerRefundId && pay
          ? await rzp.fetchRefund(String(pay.providerPaymentId), String(r.providerRefundId))
          : null;
      out(
        `REFUND ${String(r.providerRefundId ?? '-')} ours: status=${String(r.status)} wallet=${String(r.walletAmountPaise)} tax=${String(r.taxAmountPaise)} provider=${String(r.providerAmountPaise)}${theirs ? ` | razorpay: status=${theirs.status} amount=${String(theirs.amountPaise)} carriesOurRefundId=${String(theirs.refundRef === r._id.toString())}` : ''}`,
      );
    }
    const credits = ledger.filter((e) => e.type === 'RECHARGE_CREDIT').length;
    const credited = orders.filter((o) => o.status === 'credited').length;
    out(
      `CHECK recharge credits=${credits} credited orders=${credited}: ${credits === credited ? 'one credit per paid order' : 'MISMATCH'}`,
    );
  } finally {
    await conn.close();
  }
}

if (process.argv[1]?.includes('verify-6d-session')) {
  main().catch((e: unknown) => {
    out(`FAIL: ${e instanceof Error ? redactUris(e.message).slice(0, 160) : 'error'}`);
    process.exitCode = 1;
  });
}

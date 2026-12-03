import { invariantViolations, ZERO_BALANCES, type Balances } from '@spectra/billing-math';
import { trusted } from '@spectra/database';
import type { Types } from 'mongoose';
import { runWithContext, systemTenantContext, type RequestContext } from '../context';
import { openCase } from './cases';
import { balancesOf, big, moneyTxn, type BillingDeps } from './wallet';

/**
 * Reconciliation (BILL-024, BILLING_DESIGN §9). R-c: I1–I3 per wallet from the full ledger, plus
 * I6 (reserved = Σ held of active reservations). R-a (partial): captured payments that were never
 * credited and are not explained by a case. Mismatches open cases and are logged as errors;
 * nothing is "fixed" automatically.
 */

export async function reconcileWallet(
  deps: BillingDeps,
  organizationId: Types.ObjectId,
  correlationId: string,
): Promise<string[]> {
  const ctx = systemTenantContext('reconciliation-run', organizationId, correlationId);
  // 5e-B10: wallet, ledger and reservations are read from one snapshot (a read-only
  // transaction), so concurrent traffic cannot produce false violations.
  const checked = await runWithContext(ctx, () =>
    moneyTxn(deps, async (session) => {
      const wallet = await deps.billing.Wallet.findOne({ organizationId }, null, {
        session,
      }).lean();
      if (!wallet) return null;
      const sums = await deps.billing.LedgerEntry.aggregate<Record<string, unknown>>([
        { $match: { organizationId } },
        {
          $group: {
            _id: null,
            available: { $sum: '$deltas.available' },
            reserved: { $sum: '$deltas.reserved' },
            refundPending: { $sum: '$deltas.refundPending' },
            dispute: { $sum: '$deltas.dispute' },
            outstanding: { $sum: '$deltas.outstanding' },
            total: { $sum: '$amountPaise' },
            count: { $sum: 1 },
            maxSeq: { $max: '$seq' },
          },
        },
      ]).session(session);
      const s = sums[0];
      const buckets: Balances = s
        ? {
            available: big(s.available),
            reserved: big(s.reserved),
            refundPending: big(s.refundPending),
            dispute: big(s.dispute),
            outstanding: big(s.outstanding),
          }
        : { ...ZERO_BALANCES };
      const total = s ? big(s.total) : 0n;
      const violations = invariantViolations(balancesOf(wallet), { buckets, total });
      const count = s ? Number(s.count) : 0;
      if (count !== wallet.ledgerSeq || (s && Number(s.maxSeq) !== wallet.ledgerSeq)) {
        violations.push('ledger sequence');
      }
      const held = await deps.billing.Reservation.aggregate<Record<string, unknown>>([
        { $match: { organizationId, status: 'active' } },
        { $group: { _id: null, held: { $sum: '$heldPaise' } } },
      ]).session(session);
      if ((held[0] ? big(held[0].held) : 0n) !== big(wallet.reserved))
        violations.push('I6 reserved');
      // I5 per reservation: total = held + settled lines + released; open lines ⇔ active.
      const i5 = await deps.billing.Reservation.aggregate<Record<string, unknown>>([
        { $match: { organizationId } },
        {
          $match: {
            $expr: {
              $or: [
                {
                  $ne: [
                    '$totalPaise',
                    { $add: ['$heldPaise', '$settledLinePaise', '$releasedPaise'] },
                  ],
                },
                { $ne: [{ $eq: ['$openLineCount', 0] }, { $eq: ['$status', 'closed'] }] },
              ],
            },
          },
        },
        { $count: 'bad' },
      ]).session(session);
      if (i5[0]) violations.push(`I5 reservations (${String(i5[0].bad)})`);
      return { wallet, violations };
    }),
  );
  if (!checked) return [];
  const { wallet, violations } = checked;
  return runWithContext(ctx, async () => {
    if (violations.length > 0) {
      await openCase(deps, {
        kind: 'wallet_invariant',
        dedupKey: `wallet_invariant:${wallet._id.toString()}:${wallet.ledgerSeq}`,
        organizationId,
        refs: { walletId: wallet._id.toString(), seq: String(wallet.ledgerSeq) },
        actual: violations.join(', ').slice(0, 200),
        openedBy: 'reconciliation',
      });
      deps.log?.error(
        { walletId: wallet._id.toString(), violations },
        'wallet invariant violation',
      );
    }
    return violations;
  });
}

/** Daily: every wallet (R-c) and captured-but-uncredited payments (R-a). */
export async function reconcileAll(deps: BillingDeps) {
  const now = deps.now();
  const correlationId = `reconcile:${now.getTime()}`;
  const sys: RequestContext = { actor: { kind: 'system', job: 'reconciliation' }, correlationId };
  const wallets = await runWithContext(sys, () =>
    deps.billing.Wallet.find({}, { organizationId: 1 })
      .setOptions({ crossTenant: 'reconcile all wallets' })
      .lean(),
  );
  let mismatched = 0;
  for (const w of wallets) {
    if ((await reconcileWallet(deps, w.organizationId, correlationId)).length > 0) mismatched++;
  }
  const uncredited = await runWithContext(sys, () =>
    deps.billing.Payment.find({
      status: 'captured',
      credited: false,
      updatedAt: trusted({ $lte: new Date(now.getTime() - 3600_000) }) as unknown as Date,
    })
      .setOptions({ crossTenant: 'captured but uncredited payments' })
      .limit(500)
      .lean(),
  );
  for (const p of uncredited) {
    const explained = await deps.billing.ReconciliationCase.exists({
      'refs.providerPaymentId': p.providerPaymentId,
    });
    if (explained) continue;
    await openCase(deps, {
      kind: 'captured_not_credited',
      dedupKey: `captured_not_credited:${p.providerPaymentId}`,
      organizationId: p.organizationId,
      refs: { providerPaymentId: p.providerPaymentId, orderId: p.orderId.toString() },
      actual: big(p.amountPaise).toString(),
      openedBy: 'reconciliation',
    });
  }
  return { wallets: wallets.length, mismatched, uncredited: uncredited.length };
}

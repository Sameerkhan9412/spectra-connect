import { creditPortion } from '@spectra/billing-math';
import { trusted } from '@spectra/database';
import { isPaymentsProviderError } from '@spectra/payments';
import { AppError } from '@spectra/shared-types';
import type { ClientSession, Types } from 'mongoose';
import { recordAudit } from '../audit';
import type { RequestContext } from '../context';
import { queueFundsNotice } from './funds-notices';
import type { PaymentDoc, PaymentOrderDoc, RefundDoc } from './models';
import {
  afterFinalInTxn,
  applyRefundToPayment,
  findProviderRefunds,
  releaseRefundInTxn,
} from './refunds';
import { big, loadWallet, monitoringOf, postItemsInTxn, type BillingDeps } from './wallet';
import type { PostItem } from './wallet';

/**
 * Resolution of refunds that cannot finish by themselves (R51, R52). Both resolutions are driven
 * only by what the provider's API says at that moment; no one types an amount. The two-person
 * request and approval live in `admin/money-decisions.ts`.
 */

export interface MismatchEvidence {
  providerRefundId: string;
  providerStatus: 'processed' | 'failed';
  providerAmountPaise: bigint;
}

function assertSameProvider(deps: BillingDeps, refund: RefundDoc) {
  if (refund.provider !== deps.payments.name) {
    throw new AppError('CONFLICT', 'This refund belongs to a payment provider that is not active');
  }
}

const providerUnavailable = () =>
  new AppError('CONFLICT', 'The payment provider could not be read. Try again later.');

/** Reads the provider's record of a mismatched refund. Never creates or changes anything there. */
export async function readMismatchEvidence(
  deps: BillingDeps,
  refund: RefundDoc,
  payment: PaymentDoc,
): Promise<MismatchEvidence> {
  assertSameProvider(deps, refund);
  if (refund.status !== 'submitted' || !refund.needsReview || !refund.providerRefundId) {
    throw new AppError('CONFLICT', 'This refund is not waiting for a mismatch resolution');
  }
  let pr;
  try {
    pr = await deps.payments.fetchRefund(payment.providerPaymentId, refund.providerRefundId);
  } catch (err) {
    if (isPaymentsProviderError(err)) throw providerUnavailable();
    throw err;
  }
  if (
    pr.providerRefundId !== refund.providerRefundId ||
    pr.providerPaymentId !== payment.providerPaymentId
  ) {
    throw new AppError('CONFLICT', 'The provider answered about a different refund');
  }
  if (pr.status === 'pending') {
    throw new AppError('CONFLICT', 'The provider has not finished this refund yet');
  }
  return {
    providerRefundId: pr.providerRefundId,
    providerStatus: pr.status,
    providerAmountPaise: pr.amountPaise,
  };
}

/**
 * Proves that a refund we approved never reached the provider: no provider ID, no job still able to
 * send it, older than the warning threshold, and no provider refund carries our reference.
 */
export async function assertNeverSent(
  deps: BillingDeps,
  refund: RefundDoc,
  payment: PaymentDoc,
): Promise<void> {
  assertSameProvider(deps, refund);
  if (refund.status !== 'approved' || refund.providerRefundId) {
    throw new AppError('CONFLICT', 'This refund has reached the provider or is already finished');
  }
  const age = deps.now().getTime() - (refund.approvedAt ?? refund.createdAt).getTime();
  if (age < monitoringOf(deps.config).refundWarnMs) {
    throw new AppError('CONFLICT', 'Too early: wait until the warning period has passed');
  }
  const job = await deps.outbox.exists({
    dedupKey: `refund-submit:${refund._id.toString()}`,
    status: trusted({ $in: ['pending', 'dispatched'] }),
  } as never);
  if (job) throw new AppError('CONFLICT', 'The submit job is still active');
  let found;
  try {
    found = await findProviderRefunds(deps, payment.providerPaymentId, refund._id.toString());
  } catch (err) {
    if (isPaymentsProviderError(err)) throw providerUnavailable();
    throw err;
  }
  if (found.matches.length > 0) {
    throw new AppError('CONFLICT', 'The provider has a refund with our reference. Do not release.');
  }
  if (found.unreadable > 0) {
    throw new AppError('CONFLICT', 'The provider list is incomplete, so absence cannot be proven');
  }
}

/**
 * Wallet effect of settling to the provider-confirmed amount. The credit portion of what the
 * provider really refunded is debited (from the hold first); the rest of the hold is released;
 * anything above the hold comes from the available balance (or becomes an amount owed, BR-029).
 */
export function mismatchEffect(
  refund: RefundDoc,
  order: PaymentOrderDoc,
  payment: PaymentDoc,
  providerAmountPaise: bigint,
) {
  const total = big(order.totalPaise);
  const credit = big(order.creditAmountPaise);
  const remaining = credit - big(payment.walletRefundedPaise);
  const portion = creditPortion(
    providerAmountPaise > total ? total : providerAmountPaise,
    credit,
    total,
  );
  const wallet = portion < remaining ? portion : remaining > 0n ? remaining : 0n;
  const hold = big(refund.walletAmountPaise);
  const fromHold = wallet < hold ? wallet : hold;
  return {
    walletDebitPaise: wallet,
    fromHoldPaise: fromHold,
    releasePaise: hold - fromHold,
    extraDebitPaise: wallet - fromHold,
  };
}

/**
 * Applies an approved mismatch resolution inside the approval transaction. Only new ledger entries
 * are added; the original amounts on the refund stay as they were.
 */
export async function applyMismatchInTxn(
  deps: BillingDeps,
  session: ClientSession,
  ctx: RequestContext,
  organizationId: Types.ObjectId,
  refundId: Types.ObjectId,
  evidence: MismatchEvidence,
  approved?: Record<string, string>,
): Promise<void> {
  const refund = await deps.billing.Refund.findOne({ _id: refundId, organizationId }, null, {
    session,
  }).lean();
  if (!refund || refund.status !== 'submitted' || !refund.needsReview) {
    throw new AppError('CONFLICT', 'The refund changed; reload');
  }
  const subjectKey = `refund:${refund._id.toString()}`;
  const resolved = () =>
    queueFundsNotice(
      deps.outbox,
      session,
      { organizationId, event: 'discrepancy_resolved', subjectKey, subject: 'a refund' },
      deps.now(),
    );
  // What is applied must be exactly what both administrators saw (the wallet may have moved).
  const sameAsApproved = (now: Record<string, string>) => {
    if (!approved) return;
    for (const [k, v] of Object.entries(now)) {
      if (approved[k] !== v) {
        throw new AppError(
          'CONFLICT',
          'The amounts changed since the request. Reject it and request again.',
        );
      }
    }
  };
  if (evidence.providerStatus === 'failed') {
    sameAsApproved({ releasePaise: big(refund.walletAmountPaise).toString() });
    if (
      !(await releaseRefundInTxn(deps, session, ctx, refund, 'Failed at the provider', 'admin'))
    ) {
      throw new AppError('CONFLICT', 'The refund changed; reload');
    }
    await resolved();
    return;
  }
  const payment = await deps.billing.Payment.findOne(
    { _id: refund.paymentId, organizationId },
    null,
    { session },
  ).lean();
  const order = payment
    ? await deps.billing.PaymentOrder.findOne({ _id: payment.orderId, organizationId }, null, {
        session,
      }).lean()
    : null;
  if (!payment || !order) throw new AppError('CONFLICT', 'Payment records are incomplete');
  const effect = mismatchEffect(refund, order, payment, evidence.providerAmountPaise);
  sameAsApproved({
    walletDebitPaise: effect.walletDebitPaise.toString(),
    releasePaise: effect.releasePaise.toString(),
    extraDebitPaise: effect.extraDebitPaise.toString(),
  });
  const moved = await deps.billing.Refund.updateOne(
    { _id: refund._id, organizationId, status: 'submitted', version: refund.version },
    {
      $set: {
        status: 'processed',
        settled: {
          providerAmountPaise: evidence.providerAmountPaise,
          walletDebitedPaise: effect.walletDebitPaise,
        },
      },
      $inc: { version: 1 },
    },
    { session },
  );
  if (moved.modifiedCount !== 1) throw new AppError('CONFLICT', 'The refund changed; reload');
  const id = refund._id.toString();
  const ref = { kind: 'refund', id, label: 'Refund (amount corrected)' };
  const items: PostItem[] = [];
  if (effect.fromHoldPaise > 0n) {
    items.push({
      op: { type: 'REFUND_DEBIT', amount: effect.fromHoldPaise },
      idempotencyKey: `refund:${id}`,
      ref,
    });
  }
  if (effect.releasePaise > 0n) {
    items.push({
      op: { type: 'REFUND_HOLD_RELEASE', amount: effect.releasePaise },
      idempotencyKey: `refund-release:${id}`,
      ref,
    });
  }
  if (effect.extraDebitPaise > 0n) {
    items.push({
      op: { type: 'REFUND_DEBIT_EXTERNAL', amount: effect.extraDebitPaise },
      idempotencyKey: `refund-extra:${id}`,
      ref,
    });
  }
  const wallet = await loadWallet(deps, organizationId, session);
  await postItemsInTxn(deps, session, wallet, items, ctx, 'Refund amount mismatch resolution');
  await applyRefundToPayment(
    deps,
    session,
    payment._id,
    organizationId,
    evidence.providerAmountPaise,
    effect.walletDebitPaise,
  );
  await recordAudit(
    deps.core,
    ctx,
    {
      action: 'billing.refund_mismatch_resolved',
      target: { kind: 'refund', id },
      diff: {
        recordedProviderPaise: big(refund.providerAmountPaise).toString(),
        providerPaise: evidence.providerAmountPaise.toString(),
        walletDebitPaise: effect.walletDebitPaise.toString(),
        releasedPaise: effect.releasePaise.toString(),
      },
    },
    session,
    deps.now(),
  );
  await afterFinalInTxn(deps, session, refund, 'processed', 'admin');
  await resolved();
}

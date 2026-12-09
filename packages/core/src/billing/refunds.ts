import { isDuplicateKeyError, trusted } from '@spectra/database';
import { creditPortion, refundTaxPortion } from '@spectra/billing-math';
import { isPaymentsProviderError, type PaymentEvent, type ProviderRefund } from '@spectra/payments';
import { AppError } from '@spectra/shared-types';
import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { recordAudit } from '../audit';
import { assertCan } from '../authz/policy';
import {
  currentContext,
  runWithContext,
  systemTenantContext,
  type RequestContext,
} from '../context';
import { enqueue, PermanentJobError } from '../jobs/outbox';
import { adminTenantContext, assertPlatformAdmin, platformAudit } from './admin';
import type { PaymentDoc, PaymentOrderDoc, RefundDoc } from './models';
import { openCase } from './cases';
import { queueFundsNotice } from './funds-notices';
import { recordOutcomeChange, recordReconciliation } from './recon-history';
import { GRACE_MS } from './subscriptions';
import { big, isLedgerReplay, loadWallet, postInTxn, type BillingDeps, moneyTxn } from './wallet';

/**
 * Refunds (BILL-019, BR-016, SM-009) and disputes (BILL-021). NEEDS LEGAL REVIEW: refund policy
 * (U-04) and the tax split. Money moves only on: admin approval (available → refund hold), the
 * verified refund-processed event (hold → debit), a refund failure (hold → available), dispute
 * events (holds, chargeback debits, reversals). Each step has its own ledger idempotency key.
 */

const REFUNDABLE: PaymentDoc['status'][] = ['captured', 'partially_refunded'];
export const OPEN_REFUND: RefundDoc['status'][] = ['requested', 'approved', 'submitted'];

/** What finished a refund step, recorded on audits and cases (6d-S03). */
export type RefundVia = 'webhook' | 'sweeper' | 'submit' | 'monitor' | 'admin';

export async function orderOf(deps: BillingDeps, p: PaymentDoc): Promise<PaymentOrderDoc> {
  const o = await deps.billing.PaymentOrder.findOne({
    _id: p.orderId,
    organizationId: p.organizationId,
  }).lean();
  if (!o) throw new PermanentJobError('order of payment not found');
  return o;
}

/** What a billing role may request back from one payment right now (UX 5.9). */
export function refundable(
  wallet: { available: bigint; outstanding: bigint },
  order: PaymentOrderDoc,
  payment: PaymentDoc,
) {
  if (
    !payment.credited || // 5e-B03: a payment that never credited the wallet is not refunded from it
    order.purpose !== 'recharge' ||
    !REFUNDABLE.includes(payment.status) ||
    wallet.outstanding > 0n
  ) {
    return 0n;
  }
  const remaining = big(order.creditAmountPaise) - big(payment.walletRefundedPaise);
  return remaining < wallet.available ? remaining : wallet.available;
}

export function refundSplit(order: PaymentOrderDoc, walletAmount: bigint) {
  const tax = refundTaxPortion(
    big(order.taxAmountPaise),
    walletAmount,
    big(order.creditAmountPaise),
  );
  return { walletAmount, taxAmount: tax, providerAmount: walletAmount + tax };
}

const requestInput = z.strictObject({
  paymentId: z.string().refine((v) => Types.ObjectId.isValid(v)),
  amountPaise: z.string().regex(/^\d{1,12}$/),
  reason: z.string().trim().min(3).max(500),
});

/** BILL-019 step 1: tenant request (owner / billing manager, re-auth). No money moves yet. */
export async function requestRefund(deps: BillingDeps, input: unknown) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'wallet.request_refund', {
    reauth: true,
    now: deps.now(),
  });
  const parsed = requestInput.safeParse(input);
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', 'Invalid refund request');
  const amount = BigInt(parsed.data.amountPaise);
  const payment = await deps.billing.Payment.findOne({
    _id: new Types.ObjectId(parsed.data.paymentId),
    organizationId: tenant.organizationId,
  }).lean();
  if (!payment) throw new AppError('NOT_FOUND', 'Payment not found');
  const order = await orderOf(deps, payment);
  const now = deps.now();
  try {
    return await moneyTxn(deps, async (session) => {
      const wallet = await loadWallet(deps, tenant.organizationId, session);
      const max = refundable(
        { available: big(wallet.available), outstanding: big(wallet.outstanding) },
        order,
        payment,
      );
      if (big(wallet.outstanding) > 0n) {
        throw new AppError(
          'OUTSTANDING_BALANCE',
          'Refunds are not possible while an amount is owed',
        );
      }
      if (amount <= 0n || amount > max) {
        throw new AppError('VALIDATION_FAILED', 'Amount is more than can be refunded', {
          fields: ['amountPaise'],
          max: max.toString(),
        });
      }
      const split = refundSplit(order, amount);
      const [refund] = await deps.billing.Refund.create(
        [
          {
            organizationId: tenant.organizationId,
            paymentId: payment._id,
            provider: payment.provider,
            walletAmountPaise: split.walletAmount,
            taxAmountPaise: split.taxAmount,
            providerAmountPaise: split.providerAmount,
            status: 'requested',
            reason: parsed.data.reason,
            requestedBy: actor.userId,
          },
        ],
        { session },
      );
      await recordAudit(
        deps.core,
        ctx!,
        {
          action: 'billing.refund_requested',
          target: { kind: 'refund', id: refund!._id.toString() },
          diff: { walletPaise: amount.toString() },
        },
        session,
        now,
      );
      return { refundId: refund!._id.toString(), ...splitView(split) };
    });
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new AppError('CONFLICT', 'A refund for this payment is already open');
    }
    throw err;
  }
}

const splitView = (s: { walletAmount: bigint; taxAmount: bigint; providerAmount: bigint }) => ({
  walletPaise: s.walletAmount.toString(),
  taxPaise: s.taxAmount.toString(),
  totalPaise: s.providerAmount.toString(),
});

/** BILL-019 step 2: platform admin decision (MFA + re-auth). Approval = T7. */
export async function decideRefund(
  deps: BillingDeps,
  args: { refundId: string; approve: boolean; reason: string },
) {
  const ctx = currentContext();
  const admin = assertPlatformAdmin(ctx, { reauth: true, now: deps.now() });
  if (!Types.ObjectId.isValid(args.refundId) || args.reason.trim().length < 3) {
    throw new AppError('VALIDATION_FAILED', 'Refund and reason are required');
  }
  const refund = await deps.billing.Refund.findOne({ _id: new Types.ObjectId(args.refundId) })
    .setOptions({ crossTenant: 'refund decision' })
    .lean();
  if (!refund || refund.status !== 'requested')
    throw new AppError('NOT_FOUND', 'Open refund request not found');
  const org = refund.organizationId;
  const tctx = adminTenantContext(ctx!, org);
  const now = deps.now();
  await runWithContext(tctx, () =>
    moneyTxn(deps, async (session) => {
      if (!args.approve) {
        const r = await deps.billing.Refund.updateOne(
          { _id: refund._id, organizationId: org, status: 'requested' },
          {
            $set: {
              status: 'rejected',
              decidedBy: admin.userId,
              decisionReason: args.reason.trim(),
            },
            $inc: { version: 1 },
          },
          { session },
        );
        if (r.modifiedCount !== 1) throw new AppError('CONFLICT', 'Refund changed; reload');
        await closeRefundCasesInTxn(deps, session, refund, 'The refund request was rejected.');
      } else {
        const payment = await deps.billing.Payment.findOne(
          { _id: refund.paymentId, organizationId: org },
          null,
          { session },
        ).lean();
        if (!payment) throw new AppError('NOT_FOUND', 'Payment not found');
        const order = await orderOf(deps, payment);
        const wallet = await loadWallet(deps, org, session);
        const R = big(refund.walletAmountPaise);
        const max = refundable(
          { available: big(wallet.available), outstanding: big(wallet.outstanding) },
          order,
          payment,
        );
        if (R > max) {
          throw new AppError(
            'CONFLICT',
            'The wallet no longer has enough unreserved balance for this refund',
            {
              max: max.toString(),
            },
          );
        }
        const split = refundSplit(order, R);
        if (big(payment.refundedPaise) + split.providerAmount > big(payment.amountPaise)) {
          throw new AppError('CONFLICT', 'Refunds would exceed the captured amount');
        }
        await postInTxn(deps, session, wallet, [{ type: 'REFUND_HOLD', amount: R }], {
          idempotencyKey: `refund-hold:${refund._id.toString()}`,
          ref: { kind: 'refund', id: refund._id.toString(), label: 'Refund' },
          ctx: tctx,
          reason: args.reason.trim(),
        });
        const r = await deps.billing.Refund.updateOne(
          { _id: refund._id, organizationId: org, status: 'requested', version: refund.version },
          {
            $set: {
              status: 'approved',
              approvedAt: now,
              decidedBy: admin.userId,
              decisionReason: args.reason.trim(),
              taxAmountPaise: split.taxAmount,
              providerAmountPaise: split.providerAmount,
            },
            // The clock for money held starts at approval: earlier "waiting for a decision"
            // escalations must not suppress the stuck-refund escalations that follow.
            $unset: { escalationLevel: '' },
            $inc: { version: 1 },
          },
          { session },
        );
        if (r.modifiedCount !== 1) throw new AppError('CONFLICT', 'Refund changed; reload');
        await deps.billing.ReconciliationCase.updateOne(
          { dedupKey: `refund_stuck:${refund._id.toString()}`, status: 'open' },
          {
            $unset: { priority: '' },
            $push: {
              notes: { at: now, by: 'system', text: 'Approved; escalation clock restarted.' },
            },
          },
          { session },
        ).setOptions({ crossTenant: 'refund approval resets escalation' });
        const p = await deps.billing.Payment.updateOne(
          {
            _id: payment._id,
            organizationId: org,
            version: payment.version,
            status: trusted({ $in: REFUNDABLE }),
          },
          { $set: { status: 'refund_pending', priorStatus: payment.status }, $inc: { version: 1 } },
          { session },
        );
        if (p.modifiedCount !== 1) throw new AppError('CONFLICT', 'Payment changed; reload');
        await enqueue(
          deps.outbox,
          session,
          {
            type: 'payments.refund_submit',
            organizationId: org,
            dedupKey: `refund-submit:${refund._id.toString()}`,
            payload: { organizationId: org.toString(), refundId: refund._id.toString() },
          },
          now,
        );
      }
      await recordAudit(
        deps.core,
        tctx,
        {
          action: args.approve ? 'billing.refund_approved' : 'billing.refund_rejected',
          target: { kind: 'refund', id: refund._id.toString() },
        },
        session,
        now,
      );
      // 5e-S07: the platform audit row commits with the decision, or not at all.
      await platformAudit(
        deps,
        ctx!,
        {
          organizationId: org,
          action: args.approve ? 'billing.refund_approved' : 'billing.refund_rejected',
          target: { kind: 'refund', id: refund._id.toString() },
          reason: args.reason.trim(),
        },
        session,
      );
    }),
  );
  return { status: args.approve ? 'approved' : 'rejected' };
}

/**
 * Closes what was waiting on a refund that has now reached a final state: its escalation cases,
 * the history, and (only when the customer or an administrator had been told) a notice.
 */
export async function closeRefundCasesInTxn(
  deps: BillingDeps,
  session: ClientSession,
  refund: RefundDoc,
  note: string,
): Promise<void> {
  for (const kind of ['refund_stuck', 'refund_submit_ambiguous']) {
    await deps.billing.ReconciliationCase.updateOne(
      { dedupKey: `${kind}:${refund._id.toString()}`, status: 'open' },
      {
        $push: { notes: { at: deps.now(), by: 'system', text: `Closed automatically: ${note}` } },
        $set: { status: 'resolved' },
      },
      { session },
    );
  }
}

export async function afterFinalInTxn(
  deps: BillingDeps,
  session: ClientSession,
  refund: RefundDoc,
  outcome: 'processed' | 'failed',
  via: RefundVia,
) {
  await closeRefundCasesInTxn(deps, session, refund, `the refund ${outcome}.`);
  await recordReconciliation(
    deps,
    {
      organizationId: refund.organizationId,
      kind: 'refund',
      id: refund._id,
      via,
      outcome,
    },
    session,
  );
  // Customers who were told about a hold are told how it ended.
  if (refund.heldNoticeAt || refund.needsReview) {
    await queueFundsNotice(
      deps.outbox,
      session,
      {
        organizationId: refund.organizationId,
        event: outcome === 'processed' ? 'funds_charged' : 'funds_released',
        subjectKey: `refund:${refund._id.toString()}`,
        subject: 'a refund',
      },
      deps.now(),
    );
  }
}

/**
 * Releases the hold of a refund that will not happen (T8), inside the caller's transaction.
 * Returns false when the refund is no longer open.
 */
export async function releaseRefundInTxn(
  deps: BillingDeps,
  session: ClientSession,
  ctx: RequestContext,
  refund: RefundDoc,
  reason: string,
  via: RefundVia,
): Promise<boolean> {
  const org = refund.organizationId;
  const r = await deps.billing.Refund.updateOne(
    {
      _id: refund._id,
      organizationId: org,
      status: trusted({ $in: ['approved', 'submitted'] }) as unknown as 'approved',
    },
    { $set: { status: 'failed', failureReason: reason.slice(0, 300) }, $inc: { version: 1 } },
    { session },
  );
  if (r.modifiedCount !== 1) return false;
  const wallet = await loadWallet(deps, org, session);
  await postInTxn(
    deps,
    session,
    wallet,
    [{ type: 'REFUND_HOLD_RELEASE', amount: big(refund.walletAmountPaise) }],
    {
      idempotencyKey: `refund-release:${refund._id.toString()}`,
      ref: { kind: 'refund', id: refund._id.toString(), label: 'Refund failed' },
      ctx,
    },
  );
  const payment = await deps.billing.Payment.findOne(
    { _id: refund.paymentId, organizationId: org },
    null,
    { session },
  ).lean();
  if (payment?.status === 'refund_pending') {
    await deps.billing.Payment.updateOne(
      { _id: payment._id, organizationId: org, status: 'refund_pending' },
      {
        $set: { status: payment.priorStatus ?? 'captured' },
        $unset: { priorStatus: '' },
        $inc: { version: 1 },
      },
      { session },
    );
  } else if (payment && payment.priorStatus === 'refund_pending') {
    // 6d-B02: a dispute opened while this refund was in flight saved "refund_pending" as the
    // state to return to. With the refund failed, return to the pre-refund state instead.
    await deps.billing.Payment.updateOne(
      { _id: payment._id, organizationId: org, status: payment.status, version: payment.version },
      {
        $set: {
          priorStatus: big(payment.refundedPaise) > 0n ? 'partially_refunded' : 'captured',
        },
        $inc: { version: 1 },
      },
      { session },
    );
  }
  await recordAudit(
    deps.core,
    ctx,
    {
      action: 'billing.refund_failed',
      target: { kind: 'refund', id: refund._id.toString() },
      diff: { via },
    },
    session,
    deps.now(),
  );
  await afterFinalInTxn(deps, session, refund, 'failed', via);
  return true;
}

async function failRefund(
  deps: BillingDeps,
  ctx: RequestContext,
  refund: RefundDoc,
  reason: string,
  via: RefundVia,
): Promise<'failed' | 'already'> {
  try {
    return await moneyTxn(deps, async (session) =>
      (await releaseRefundInTxn(deps, session, ctx, refund, reason, via)) ? 'failed' : 'already',
    );
  } catch (err) {
    if (isLedgerReplay(err)) return 'already';
    throw err;
  }
}

/** True when what we recorded, and what the provider reports, do not agree (R51). */
function amountsDisagree(refund: RefundDoc, providerAmountPaise: bigint): boolean {
  const recorded = big(refund.providerAmountPaise);
  return (
    providerAmountPaise !== recorded ||
    recorded !== big(refund.walletAmountPaise) + big(refund.taxAmountPaise)
  );
}

/**
 * R51: the provider's amount disagrees with ours. The hold stays, nothing is debited or released
 * automatically from now on, and a case asks for a two-person resolution.
 */
export async function flagRefundMismatch(
  deps: BillingDeps,
  refund: RefundDoc,
  pr: { providerRefundId: string; amountPaise: bigint },
  via: RefundVia,
): Promise<void> {
  const org = refund.organizationId;
  const now = deps.now();
  await runWithContext(
    systemTenantContext('billing-refund', org, `mismatch:${refund._id.toString()}`),
    () =>
      moneyTxn(deps, async (session) => {
        const r = await deps.billing.Refund.updateOne(
          {
            _id: refund._id,
            organizationId: org,
            status: trusted({ $in: ['approved', 'submitted'] }) as unknown as 'approved',
            needsReview: trusted({ $ne: true }),
          },
          {
            $set: {
              status: 'submitted',
              needsReview: true,
              providerRefundId: refund.providerRefundId ?? pr.providerRefundId,
              mismatch: { providerAmountPaise: pr.amountPaise, detectedAt: now, via },
            },
            $inc: { version: 1 },
          },
          { session },
        );
        if (r.modifiedCount !== 1) return;
        await openCase(
          deps,
          {
            kind: 'refund_amount_mismatch',
            dedupKey: `refund_amount_mismatch:${pr.providerRefundId}`,
            organizationId: org,
            refs: { refundId: refund._id.toString(), providerRefundId: pr.providerRefundId },
            expected: big(refund.providerAmountPaise).toString(),
            actual: pr.amountPaise.toString(),
            openedBy: via,
          },
          session,
        );
        await recordReconciliation(
          deps,
          {
            organizationId: org,
            kind: 'refund',
            id: refund._id,
            via,
            outcome: 'amount_mismatch',
            detail: `expected ${big(refund.providerAmountPaise)} provider ${pr.amountPaise}`,
          },
          session,
        );
        await queueFundsNotice(
          deps.outbox,
          session,
          {
            organizationId: org,
            event: 'funds_investigation',
            subjectKey: `refund:${refund._id.toString()}`,
            subject: 'a refund',
          },
          now,
        );
      }),
  );
}

/**
 * R52: records the provider's refund on our approved request (found by its receipt, which is our
 * refund ID), so it is never created a second time.
 */
export async function adoptProviderRefund(
  deps: BillingDeps,
  refund: RefundDoc,
  pr: ProviderRefund,
  via: RefundVia,
): Promise<void> {
  const org = refund.organizationId;
  await runWithContext(
    systemTenantContext('billing-refund', org, `adopt:${refund._id.toString()}`),
    () =>
      deps.billing.Refund.updateOne(
        { _id: refund._id, organizationId: org, status: 'approved' },
        {
          $set: {
            status: 'submitted',
            providerRefundId: pr.providerRefundId,
            submittedAt: deps.now(),
          },
          $inc: { version: 1 },
        },
      ).catch((err: unknown) => {
        if (!isDuplicateKeyError(err)) throw err; // the processed event recorded it first
      }),
  );
  await recordReconciliation(deps, {
    organizationId: org,
    kind: 'refund',
    id: refund._id,
    via,
    outcome: 'provider_refund_adopted',
    detail: pr.providerRefundId,
  });
  if (pr.status !== 'failed' && amountsDisagree(refund, pr.amountPaise)) {
    await flagRefundMismatch(deps, { ...refund, providerRefundId: pr.providerRefundId }, pr, via);
  }
}

/** The provider refunds of a payment that carry our refund ID. */
export async function findProviderRefunds(
  deps: BillingDeps,
  providerPaymentId: string,
  refundId: string,
): Promise<{ matches: ProviderRefund[]; unreadable: number }> {
  const { refunds, unreadable } = await deps.payments.listRefunds(providerPaymentId);
  return {
    matches: refunds.filter(
      (r) => r.refundRef === refundId && r.providerPaymentId === providerPaymentId,
    ),
    unreadable,
  };
}

/** Worker: creates the provider refund after approval (outside any transaction). */
export async function submitRefund(
  deps: BillingDeps,
  organizationId: Types.ObjectId,
  refundId: string,
  correlationId: string,
  attempt = 1,
) {
  if (!Types.ObjectId.isValid(refundId)) throw new PermanentJobError('bad refund id');
  const ctx = systemTenantContext('billing-refund', organizationId, correlationId);
  await runWithContext(ctx, async () => {
    const refund = await deps.billing.Refund.findOne({
      _id: new Types.ObjectId(refundId),
      organizationId,
    }).lean();
    if (!refund || refund.status !== 'approved') return; // already submitted or finished
    const payment = await deps.billing.Payment.findOne({
      _id: refund.paymentId,
      organizationId,
    }).lean();
    if (!payment) throw new PermanentJobError('payment not found');
    // R52: ask first. An earlier attempt (timeout, crash, replayed job) may already have created
    // it; if the question itself fails, nothing is created and the job is retried.
    const existing = await findProviderRefunds(deps, payment.providerPaymentId, refundId);
    if (existing.matches.length === 1) {
      await adoptProviderRefund(deps, refund, existing.matches[0]!, 'submit');
      return;
    }
    if (existing.matches.length > 1 || existing.unreadable > 0) {
      await openCase(deps, {
        kind: 'refund_submit_ambiguous',
        dedupKey: `refund_submit_ambiguous:${refund._id.toString()}`,
        organizationId,
        refs: { refundId: refund._id.toString() },
        openedBy: 'billing-refund',
      });
      await recordOutcomeChange(
        deps,
        { kind: 'refund', id: refund._id, ...pick(refund) },
        'submit',
        'ambiguous',
      );
      return;
    }
    try {
      const pr = await deps.payments.createRefund({
        providerPaymentId: payment.providerPaymentId,
        amountPaise: big(refund.providerAmountPaise),
        refundRef: refund._id.toString(),
      });
      await deps.billing.Refund.updateOne(
        { _id: refund._id, organizationId, status: 'approved' },
        {
          $set: {
            status: 'submitted',
            providerRefundId: pr.providerRefundId,
            submittedAt: deps.now(),
          },
          $inc: { version: 1 },
        },
      )
        .then(async (u) => {
          if (u.modifiedCount === 1) return;
          // The refund left `approved` while the provider call was in flight (for example an
          // administrator released it as "never sent"). The money has gone out: say so loudly.
          const now = await deps.billing.Refund.findOne({
            _id: refund._id,
            organizationId,
          }).lean();
          if (now?.providerRefundId !== pr.providerRefundId) {
            await openCase(deps, {
              kind: 'refund_paid_after_release',
              dedupKey: `refund_paid_after_release:${refund._id.toString()}`,
              organizationId,
              refs: { refundId: refund._id.toString(), providerRefundId: pr.providerRefundId },
              expected: 'no provider refund',
              actual: 'provider refund exists',
              openedBy: 'billing-refund',
            });
            await recordOutcomeChange(
              deps,
              { kind: 'refund', id: refund._id, ...pick(refund) },
              'submit',
              'paid_after_release',
            );
          }
        })
        .catch((err: unknown) => {
          if (!isDuplicateKeyError(err)) throw err; // the processed event recorded it first
        });
      if (amountsDisagree(refund, pr.amountPaise)) {
        await flagRefundMismatch(
          deps,
          { ...refund, providerRefundId: pr.providerRefundId },
          pr,
          'submit',
        );
      }
    } catch (err) {
      if (isPaymentsProviderError(err) && !err.retryable) {
        if (attempt > 1) {
          // 5e-B01: an earlier attempt may have created the refund at the provider (timeout).
          // Releasing the hold now could pay out twice; keep it and let an operator decide.
          await openCase(deps, {
            kind: 'refund_submit_ambiguous',
            dedupKey: `refund_submit_ambiguous:${refund._id.toString()}`,
            organizationId,
            refs: { refundId: refund._id.toString() },
            openedBy: 'billing-refund',
          });
          return;
        }
        await failRefund(deps, ctx, refund, 'The payment provider refused the refund', 'submit');
        return;
      }
      throw err; // retried with backoff by the outbox
    }
  });
}

async function paymentByProviderId(
  deps: BillingDeps,
  providerPaymentId: string,
  correlationId: string,
) {
  return runWithContext(
    { actor: { kind: 'system', job: 'webhook-processor' }, correlationId },
    () =>
      deps.billing.Payment.findOne({ provider: deps.payments.name, providerPaymentId })
        .setOptions({ crossTenant: 'map provider payment to organization' })
        .lean(),
  );
}

/** refund.* events (T8), including refunds made outside the platform. */
export async function handleRefundEvent(
  deps: BillingDeps,
  event: Extract<PaymentEvent, { kind: 'refund' }>,
  correlationId: string,
  via: RefundVia = 'webhook',
): Promise<string> {
  const pr = event.refund;
  const payment = await paymentByProviderId(deps, pr.providerPaymentId, correlationId);
  if (!payment) {
    await openCase(deps, {
      kind: 'refund_unknown_payment',
      dedupKey: `refund_unknown_payment:${pr.providerRefundId}`,
      refs: { providerRefundId: pr.providerRefundId, providerPaymentId: pr.providerPaymentId },
      actual: pr.amountPaise.toString(),
      openedBy: via,
    });
    return 'unknown_payment';
  }
  const org = payment.organizationId;
  const ctx = systemTenantContext('billing-refund', org, correlationId);
  return runWithContext(ctx, async () => {
    let refund =
      pr.refundRef && Types.ObjectId.isValid(pr.refundRef)
        ? await deps.billing.Refund.findOne({
            _id: new Types.ObjectId(pr.refundRef),
            organizationId: org,
            paymentId: payment._id,
          }).lean()
        : null;
    refund ??= await deps.billing.Refund.findOne({
      organizationId: org,
      provider: payment.provider,
      providerRefundId: pr.providerRefundId,
    }).lean();
    // 5e-B01: our refund only matches while it is in flight and has no other provider refund.
    // Anything else (a second provider refund for the same request, a refund processed after we
    // marked it failed) is handled as a refund outside the platform: debit + case, never dropped.
    const inFlight =
      !!refund &&
      (refund.status === 'approved' || refund.status === 'submitted') &&
      (!refund.providerRefundId || refund.providerRefundId === pr.providerRefundId);
    if (refund && !inFlight && refund.providerRefundId === pr.providerRefundId) {
      return event.event === 'refund.created' ? 'noted' : 'already';
    }
    // R51: under review, no report moves money; the two-person resolution reads the provider.
    if (refund && inFlight && refund.needsReview) return 'under_review';
    if (
      refund &&
      inFlight &&
      event.event !== 'refund.failed' &&
      amountsDisagree(refund, pr.amountPaise)
    ) {
      await flagRefundMismatch(deps, refund, pr, via);
      return 'mismatch';
    }
    if (event.event === 'refund.created') return 'noted';
    if (refund && inFlight) {
      if (event.event === 'refund.failed')
        return failRefund(deps, ctx, refund, 'Refund failed at the provider', via);
      // refund.processed
      try {
        return await moneyTxn(deps, async (session) => {
          const r = await deps.billing.Refund.updateOne(
            {
              _id: refund._id,
              organizationId: org,
              status: trusted({ $in: ['approved', 'submitted'] }) as unknown as 'approved',
            },
            {
              $set: { status: 'processed', providerRefundId: pr.providerRefundId },
              $inc: { version: 1 },
            },
            { session },
          );
          if (r.modifiedCount !== 1) return 'already';
          const wallet = await loadWallet(deps, org, session);
          await postInTxn(
            deps,
            session,
            wallet,
            [{ type: 'REFUND_DEBIT', amount: big(refund.walletAmountPaise) }],
            {
              idempotencyKey: `refund:${refund._id.toString()}`,
              ref: { kind: 'refund', id: refund._id.toString(), label: 'Refund' },
              ctx,
            },
          );
          await applyRefundToPayment(
            deps,
            session,
            payment._id,
            org,
            big(refund.providerAmountPaise),
            big(refund.walletAmountPaise),
          );
          await recordAudit(
            deps.core,
            ctx,
            {
              action: 'billing.refund_processed',
              target: { kind: 'refund', id: refund._id.toString() },
              diff: { via },
            },
            session,
            deps.now(),
          );
          await afterFinalInTxn(deps, session, refund, 'processed', via);
          return 'processed';
        });
      } catch (err) {
        if (isLedgerReplay(err)) return 'already';
        throw err;
      }
    }
    if (event.event !== 'refund.processed') return 'ignored';
    // A refund made outside the platform (e.g. the provider dashboard): debit its credit portion
    // (or record it as owed) and open a case (BILL-019, NEEDS LEGAL REVIEW).
    const order = await orderOf(deps, payment);
    // 5e-B03/B06: only payments that credited the wallet are debited, and never beyond what is
    // left of their credit amount.
    const remainingCredit = big(order.creditAmountPaise) - big(payment.walletRefundedPaise);
    const portion =
      order.purpose === 'recharge' && payment.credited
        ? creditPortion(
            pr.amountPaise > big(order.totalPaise) ? big(order.totalPaise) : pr.amountPaise,
            big(order.creditAmountPaise),
            big(order.totalPaise),
          )
        : 0n;
    const walletPart =
      portion < remainingCredit ? portion : remainingCredit > 0n ? remainingCredit : 0n;
    try {
      return await moneyTxn(deps, async (session) => {
        const [ext] = await deps.billing.Refund.create(
          [
            {
              organizationId: org,
              paymentId: payment._id,
              provider: payment.provider,
              providerRefundId: pr.providerRefundId,
              walletAmountPaise: walletPart,
              taxAmountPaise: pr.amountPaise - walletPart,
              providerAmountPaise: pr.amountPaise,
              status: 'external',
              reason: 'Refund made outside the platform',
              requestedBy: 'provider',
            },
          ],
          { session },
        );
        if (walletPart > 0n) {
          const wallet = await loadWallet(deps, org, session);
          await postInTxn(
            deps,
            session,
            wallet,
            [{ type: 'REFUND_DEBIT_EXTERNAL', amount: walletPart }],
            {
              idempotencyKey: `refund-ext:${pr.providerRefundId}`,
              ref: {
                kind: 'refund',
                id: ext!._id.toString(),
                label: 'Refund (outside the platform)',
              },
              ctx,
            },
          );
        }
        await applyRefundToPayment(deps, session, payment._id, org, pr.amountPaise, walletPart);
        await openCase(
          deps,
          {
            kind: 'external_refund',
            dedupKey: `external_refund:${pr.providerRefundId}`,
            organizationId: org,
            refs: { providerRefundId: pr.providerRefundId, paymentId: payment._id.toString() },
            actual: pr.amountPaise.toString(),
            openedBy: via,
          },
          session,
        );
        return 'external';
      });
    } catch (err) {
      if (isLedgerReplay(err) || isDuplicateKeyError(err)) return 'already';
      throw err;
    }
  });
}

export async function applyRefundToPayment(
  deps: BillingDeps,
  session: ClientSession,
  paymentId: Types.ObjectId,
  org: Types.ObjectId,
  providerAmount: bigint,
  walletAmount: bigint,
) {
  const p = await deps.billing.Payment.findOne({ _id: paymentId, organizationId: org }, null, {
    session,
  }).lean();
  if (!p) throw new PermanentJobError('payment not found');
  const refunded = big(p.refundedPaise) + providerAmount;
  const walletRefunded = big(p.walletRefundedPaise) + walletAmount;
  if (refunded > big(p.amountPaise)) {
    await openCase(
      deps,
      {
        kind: 'refunds_exceed_capture',
        dedupKey: `refunds_exceed_capture:${p._id.toString()}:${refunded.toString()}`,
        organizationId: org,
        refs: { paymentId: p._id.toString() },
        expected: big(p.amountPaise).toString(),
        actual: refunded.toString(),
        openedBy: 'webhook',
      },
      session,
    );
  }
  const status =
    p.status === 'disputed' || p.status === 'lost'
      ? p.status
      : refunded >= big(p.amountPaise)
        ? 'refunded'
        : 'partially_refunded';
  const disputed = p.status === 'disputed' || p.status === 'lost';
  const res = await deps.billing.Payment.updateOne(
    { _id: p._id, organizationId: org, version: p.version },
    {
      // 5e-B04: while disputed, keep priorStatus (the state a won dispute returns to) current.
      $set: {
        refundedPaise: refunded,
        walletRefundedPaise: walletRefunded,
        status,
        ...(disputed
          ? { priorStatus: refunded >= big(p.amountPaise) ? 'refunded' : 'partially_refunded' }
          : {}),
      },
      ...(disputed ? {} : { $unset: { priorStatus: '' } }),
      $inc: { version: 1 },
    },
    { session },
  );
  if (res.modifiedCount !== 1) throw new AppError('CONFLICT', 'Payment changed concurrently');
}

/** payment.dispute.* events (BILL-021, T9). */
export async function handleDisputeEvent(
  deps: BillingDeps,
  event: Extract<PaymentEvent, { kind: 'dispute' }>,
  correlationId: string,
): Promise<string> {
  const d = event.dispute;
  const kind = event.event.replace('payment.dispute.', '');
  if (kind !== 'created' && kind !== 'won' && kind !== 'lost') return 'noted';
  const payment = await paymentByProviderId(deps, d.providerPaymentId, correlationId);
  if (!payment) {
    await openCase(deps, {
      kind: 'dispute_unknown_payment',
      dedupKey: `dispute_unknown_payment:${d.providerDisputeId}`,
      refs: { providerDisputeId: d.providerDisputeId, providerPaymentId: d.providerPaymentId },
      openedBy: 'webhook',
    });
    return 'unknown_payment';
  }
  const org = payment.organizationId;
  const ctx = systemTenantContext('billing-dispute', org, correlationId);
  const order = await runWithContext(ctx, () => orderOf(deps, payment));
  const now = deps.now();
  return runWithContext(ctx, async () => {
    try {
      return await moneyTxn(deps, async (session) => {
        let dispute = await deps.billing.Dispute.findOne(
          {
            organizationId: org,
            provider: payment.provider,
            providerDisputeId: d.providerDisputeId,
          },
          null,
          { session },
        ).lean();
        const current = await deps.billing.Payment.findOne(
          { _id: payment._id, organizationId: org },
          null,
          { session },
        ).lean();
        if (!current) throw new PermanentJobError('payment not found');
        const left = big(order.creditAmountPaise) - big(current.walletRefundedPaise);
        const portion =
          order.purpose === 'recharge' && current.credited
            ? creditPortion(
                d.amountPaise > big(order.totalPaise) ? big(order.totalPaise) : d.amountPaise,
                big(order.creditAmountPaise),
                big(order.totalPaise),
              )
            : 0n;
        // 5e-B03/B06: uncredited payments never touch the wallet; cap at the unrefunded credit.
        const z = portion < left ? portion : left > 0n ? left : 0n;
        const wallet = await loadWallet(deps, org, session);
        const ledgerRef = { kind: 'dispute', id: d.providerDisputeId, label: 'Payment dispute' };
        if (!dispute) {
          const y =
            kind === 'created' && z > 0n
              ? z < big(wallet.available)
                ? z
                : big(wallet.available)
              : 0n;
          const [created] = await deps.billing.Dispute.create(
            [
              {
                organizationId: org,
                paymentId: payment._id,
                provider: payment.provider,
                providerDisputeId: d.providerDisputeId,
                amountPaise: d.amountPaise,
                creditPortionPaise: z,
                holdPaise: y,
                status: 'open',
              },
            ],
            { session },
          );
          dispute = created!.toObject();
          if (y > 0n) {
            await postInTxn(deps, session, wallet, [{ type: 'DISPUTE_HOLD', amount: y }], {
              idempotencyKey: `dispute-hold:${d.providerDisputeId}`,
              ref: ledgerRef,
              ctx,
            });
          }
          if (current.status !== 'disputed' && current.status !== 'lost') {
            // 5e-B04: version read in this transaction; a lost update would leave it refundable.
            const pu = await deps.billing.Payment.updateOne(
              { _id: current._id, organizationId: org, version: current.version },
              { $set: { status: 'disputed', priorStatus: current.status }, $inc: { version: 1 } },
              { session },
            );
            if (pu.modifiedCount !== 1)
              throw new AppError('CONFLICT', 'Payment changed concurrently');
          }
          if (order.purpose === 'subscription')
            await subscriptionPastDue(deps, session, org, ctx, now);
          await recordAudit(
            deps.core,
            ctx,
            {
              action: 'billing.dispute_opened',
              target: { kind: 'dispute', id: dispute._id.toString() },
            },
            session,
            now,
          );
          if (kind === 'created') return 'opened';
        }
        if (kind === 'won' && dispute.status === 'lost') {
          // BILL-021 / 5e-B05: won after lost → reverse the chargeback (outstanding rule applies).
          const res = await deps.billing.Dispute.updateOne(
            { _id: dispute._id, organizationId: org, status: 'lost', version: dispute.version },
            { $set: { status: 'won' }, $inc: { version: 1 } },
            { session },
          );
          if (res.modifiedCount !== 1) return 'already';
          if (big(dispute.creditPortionPaise) > 0n) {
            await postInTxn(
              deps,
              session,
              wallet,
              [{ type: 'CHARGEBACK_REVERSAL', amount: big(dispute.creditPortionPaise) }],
              { idempotencyKey: `chargeback-reversal:${d.providerDisputeId}`, ref: ledgerRef, ctx },
            );
          }
          await recordAudit(
            deps.core,
            ctx,
            {
              action: 'billing.dispute_won_after_loss',
              target: { kind: 'dispute', id: dispute._id.toString() },
            },
            session,
            now,
          );
          return 'reversed';
        }
        if (kind === 'created' || dispute.status !== 'open') return 'already';
        const res = await deps.billing.Dispute.updateOne(
          { _id: dispute._id, organizationId: org, status: 'open', version: dispute.version },
          { $set: { status: kind }, $inc: { version: 1 } },
          { session },
        );
        if (res.modifiedCount !== 1) return 'already';
        const fresh = await loadWallet(deps, org, session);
        const held = big(dispute.holdPaise);
        if (kind === 'won' && held > 0n) {
          await postInTxn(deps, session, fresh, [{ type: 'DISPUTE_HOLD_RELEASE', amount: held }], {
            idempotencyKey: `dispute-release:${d.providerDisputeId}`,
            ref: ledgerRef,
            ctx,
          });
        }
        if (kind === 'lost' && big(dispute.creditPortionPaise) > 0n) {
          await postInTxn(
            deps,
            session,
            fresh,
            [{ type: 'CHARGEBACK_DEBIT', lost: big(dispute.creditPortionPaise), held }],
            { idempotencyKey: `chargeback:${d.providerDisputeId}`, ref: ledgerRef, ctx },
          );
        }
        const p = await deps.billing.Payment.findOne(
          { _id: payment._id, organizationId: org },
          null,
          {
            session,
          },
        ).lean();
        if (p?.status === 'disputed') {
          await deps.billing.Payment.updateOne(
            { _id: p._id, organizationId: org, version: p.version },
            kind === 'lost'
              ? { $set: { status: 'lost' }, $unset: { priorStatus: '' }, $inc: { version: 1 } }
              : {
                  $set: { status: p.priorStatus ?? 'captured' },
                  $unset: { priorStatus: '' },
                  $inc: { version: 1 },
                },
            { session },
          );
        }
        await recordAudit(
          deps.core,
          ctx,
          {
            action: `billing.dispute_${kind}`,
            target: { kind: 'dispute', id: dispute._id.toString() },
          },
          session,
          now,
        );
        return kind;
      });
    } catch (err) {
      if (isLedgerReplay(err) || isDuplicateKeyError(err)) return 'already';
      throw err;
    }
  });
}

/** BILL-021: a dispute on a subscription payment moves an active subscription to past_due. */
async function subscriptionPastDue(
  deps: BillingDeps,
  session: ClientSession,
  org: Types.ObjectId,
  ctx: RequestContext,
  now: Date,
) {
  const sub = await deps.billing.Subscription.findOne(
    { organizationId: org, status: 'active' },
    null,
    {
      session,
    },
  ).lean();
  if (!sub) return;
  await deps.billing.Subscription.updateOne(
    { _id: sub._id, organizationId: org, version: sub.version },
    {
      $set: { status: 'past_due', graceEndsAt: new Date(now.getTime() + GRACE_MS) },
      $inc: { version: 1 },
    },
    { session },
  );
  await recordAudit(
    deps.core,
    ctx,
    {
      action: 'subscription.past_due',
      target: { kind: 'subscription', id: sub._id.toString() },
      diff: { from: 'active', to: 'past_due', cause: 'dispute' },
    },
    session,
    now,
  );
}

const REFUND_CHECK_AFTER_MS = 2 * 60_000;

const pick = (r: RefundDoc) => ({
  organizationId: r.organizationId,
  ...(r.lastOutcome ? { lastOutcome: r.lastOutcome } : {}),
});

/** Every sweep for a day, then hourly to a week, then every six hours. Never stops. */
export function refundCheckDelay(refund: RefundDoc, now: Date): number {
  const age = now.getTime() - (refund.approvedAt ?? refund.createdAt).getTime();
  if (age < 24 * 3600_000) return 0;
  return age < 7 * 24 * 3600_000 ? 3600_000 : 6 * 3600_000;
}

/**
 * 6d: finishes submitted refunds from the provider's own record. Webhooks normally do this, but
 * none arrive without a public tunnel (P6-3) and one can be lost. Each check reads the refund
 * (`GET …/payments/:id/refunds/:id`); a final state goes through the same handler as a verified
 * `refund.processed` / `refund.failed` webhook, so money moves once whichever arrives first.
 * Runs with the payments sweep (every 5 min).
 */
export async function sweepSubmittedRefunds(
  deps: BillingDeps,
  limit = 50,
): Promise<{ checked: number; finished: number }> {
  const now = deps.now();
  const correlationId = `refund-sweep:${now.getTime()}`;
  const sys: RequestContext = { actor: { kind: 'system', job: 'scheduler' }, correlationId };
  const due = await runWithContext(sys, () =>
    deps.billing.Refund.find({
      status: 'submitted',
      provider: deps.payments.name, // 6d-B07: never check one provider's refunds with another
      needsReview: trusted({ $ne: true }) as unknown as boolean, // 6d-B03
      nextCheckAt: trusted({ $not: { $gt: now } }) as unknown as Date, // R52: older, less often
      providerRefundId: trusted({ $type: 'string' }) as unknown as string,
      updatedAt: trusted({
        $lte: new Date(now.getTime() - REFUND_CHECK_AFTER_MS),
      }) as unknown as Date,
    })
      .setOptions({ crossTenant: 'refund sweeper' })
      .sort({ updatedAt: 1 })
      .limit(limit)
      .lean(),
  );
  let checked = 0;
  let finished = 0;
  for (const refund of due) {
    // Claim: the next check waits another interval (other workers skip this one).
    const claimed = await runWithContext(sys, () =>
      deps.billing.Refund.updateOne(
        { _id: refund._id, status: 'submitted', updatedAt: refund.updatedAt },
        {
          $set: {
            updatedAt: now,
            nextCheckAt: new Date(now.getTime() + refundCheckDelay(refund, now)),
          },
        },
        { timestamps: false },
      ).setOptions({ crossTenant: 'refund sweeper claim' }),
    );
    if (claimed.modifiedCount !== 1) continue;
    checked++;
    const payment = await runWithContext(sys, () =>
      deps.billing.Payment.findOne({ _id: refund.paymentId, organizationId: refund.organizationId })
        .setOptions({ crossTenant: 'refund sweeper payment' })
        .lean(),
    );
    if (!payment) continue;
    const subject = { kind: 'refund' as const, id: refund._id, ...pick(refund) };
    try {
      const pr = await deps.payments.fetchRefund(
        payment.providerPaymentId,
        refund.providerRefundId!,
      );
      // The provider must answer about this exact refund and payment.
      if (
        pr.providerRefundId !== refund.providerRefundId ||
        pr.providerPaymentId !== payment.providerPaymentId
      ) {
        deps.log?.warn({ refundId: refund._id.toString() }, 'refund check: provider ID mismatch');
        await openCase(deps, {
          kind: 'refund_provider_ambiguous',
          dedupKey: `refund_provider_ambiguous:${refund._id.toString()}`,
          organizationId: refund.organizationId,
          refs: { refundId: refund._id.toString() },
          openedBy: 'sweeper',
        });
        await recordOutcomeChange(deps, subject, 'sweeper', 'ambiguous_response');
        continue;
      }
      if (pr.status !== 'failed' && amountsDisagree(refund, pr.amountPaise)) {
        await flagRefundMismatch(deps, refund, pr, 'sweeper');
        continue;
      }
      if (pr.status === 'pending') {
        await recordOutcomeChange(deps, subject, 'sweeper', 'pending');
        continue;
      }
      const outcome = await handleRefundEvent(
        deps,
        {
          kind: 'refund',
          eventId: `refund-sweep:${pr.providerRefundId}:${pr.status}`,
          event: pr.status === 'processed' ? 'refund.processed' : 'refund.failed',
          refund: pr,
        },
        correlationId,
        'sweeper',
      );
      if (outcome === 'processed' || outcome === 'failed') finished++;
    } catch (err) {
      await recordOutcomeChange(deps, subject, 'sweeper', 'provider_error').catch(() => undefined);
      // 6d-B06: one refund's failure never stops the rest of the batch.
      deps.log?.warn(
        { refundId: refund._id.toString(), err: (err as Error).name },
        'refund check failed',
      );
    }
  }
  return { checked, finished };
}

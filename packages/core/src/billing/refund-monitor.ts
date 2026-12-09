import { trusted } from '@spectra/database';
import type { ClientSession } from 'mongoose';
import { runWithContext, systemTenantContext, type RequestContext } from '../context';
import { platformAudit } from './admin';
import { openCase } from './cases';
import type { CasePriority, RefundDoc } from './models';
import { recordOutcomeChange, recordReconciliation } from './recon-history';
import { adoptProviderRefund, findProviderRefunds, OPEN_REFUND, refundCheckDelay } from './refunds';
import { monitoringOf, moneyTxn, type BillingDeps } from './wallet';

/**
 * R52: watches refunds that have not finished.
 * 1. An approved refund without a provider ID is looked up at the provider by our reference and
 *    adopted if found. It is never re-sent from here.
 * 2. Unresolved refunds escalate by age (internal thresholds): warning → billing administrator →
 *    high priority. Escalation changes no money.
 */

export type NotifyEscalation = (
  session: ClientSession,
  e: { refundId: string; priority: CasePriority; hours: number },
) => Promise<void>;

const MIN_LOOKUP_GAP_MS = 5 * 60_000;
const PRIORITY: Record<1 | 2 | 3, CasePriority> = { 1: 'warning', 2: 'billing', 3: 'high' };

const subjectOf = (r: RefundDoc) => ({
  kind: 'refund' as const,
  id: r._id,
  organizationId: r.organizationId,
  ...(r.lastOutcome ? { lastOutcome: r.lastOutcome } : {}),
});

async function adoptUnsubmitted(deps: BillingDeps, sys: RequestContext, limit: number) {
  const now = deps.now();
  const due = await runWithContext(sys, () =>
    deps.billing.Refund.find({
      status: 'approved',
      provider: deps.payments.name,
      providerRefundId: trusted({ $exists: false }) as unknown as string,
      updatedAt: trusted({
        $lte: new Date(now.getTime() - MIN_LOOKUP_GAP_MS),
      }) as unknown as Date,
      nextCheckAt: trusted({ $not: { $gt: now } }) as unknown as Date,
    })
      .setOptions({ crossTenant: 'refund monitor' })
      .sort({ nextCheckAt: 1, updatedAt: 1 })
      .limit(limit)
      .lean(),
  );
  let adopted = 0;
  for (const refund of due) {
    const wait = Math.max(refundCheckDelay(refund, now), MIN_LOOKUP_GAP_MS);
    const claimed = await runWithContext(sys, () =>
      deps.billing.Refund.updateOne(
        {
          _id: refund._id,
          status: 'approved',
          updatedAt: refund.updatedAt,
          // Compare-and-set on the schedule itself: only one worker claims a due check.
          nextCheckAt: refund.nextCheckAt ?? (trusted({ $exists: false }) as unknown as Date),
        },
        { $set: { nextCheckAt: new Date(now.getTime() + wait) } },
        { timestamps: false },
      ).setOptions({ crossTenant: 'refund monitor claim' }),
    );
    if (claimed.modifiedCount !== 1) continue;
    const subject = subjectOf(refund);
    try {
      const payment = await runWithContext(sys, () =>
        deps.billing.Payment.findOne({
          _id: refund.paymentId,
          organizationId: refund.organizationId,
        })
          .setOptions({ crossTenant: 'refund monitor payment' })
          .lean(),
      );
      if (!payment) continue;
      const { matches, unreadable } = await findProviderRefunds(
        deps,
        payment.providerPaymentId,
        refund._id.toString(),
      );
      if (matches.length === 1) {
        await adoptProviderRefund(deps, refund, matches[0]!, 'monitor');
        adopted++;
      } else if (matches.length > 1 || unreadable > 0) {
        await runWithContext(
          systemTenantContext('billing-refund', refund.organizationId, sys.correlationId),
          () =>
            openCase(deps, {
              kind: 'refund_provider_ambiguous',
              dedupKey: `refund_provider_ambiguous:${refund._id.toString()}`,
              organizationId: refund.organizationId,
              refs: { refundId: refund._id.toString() },
              openedBy: 'monitor',
            }),
        );
        await recordOutcomeChange(deps, subject, 'monitor', 'ambiguous_response');
      } else {
        await recordOutcomeChange(deps, subject, 'monitor', 'not_at_provider');
      }
    } catch (err) {
      await recordOutcomeChange(deps, subject, 'monitor', 'provider_error').catch(() => undefined);
      deps.log?.warn(
        { refundId: refund._id.toString(), err: (err as Error).name },
        'refund lookup failed',
      );
    }
  }
  return adopted;
}

async function escalate(
  deps: BillingDeps,
  sys: RequestContext,
  notify: NotifyEscalation | undefined,
  limit: number,
) {
  const now = deps.now();
  const m = monitoringOf(deps.config);
  const thresholds = { 1: m.refundWarnMs, 2: m.refundEscalateMs, 3: m.refundUrgentMs } as const;
  let escalated = 0;
  // Highest first: a refund that crossed several thresholds while nothing ran escalates once.
  for (const level of [3, 2, 1] as const) {
    const threshold = thresholds[level];
    const due = await runWithContext(sys, () =>
      deps.billing.Refund.find({
        status: trusted({ $in: OPEN_REFUND }) as unknown as 'approved',
        escalationLevel: trusted({ $not: { $gte: level } }) as unknown as number,
        createdAt: trusted({ $lte: new Date(now.getTime() - threshold) }) as unknown as Date,
        $or: [
          { approvedAt: trusted({ $exists: false }) },
          { approvedAt: trusted({ $lte: new Date(now.getTime() - threshold) }) },
        ],
      })
        .setOptions({ crossTenant: 'refund escalation' })
        .sort({ createdAt: 1 })
        .limit(limit)
        .lean(),
    );
    for (const refund of due) {
      if (now.getTime() - (refund.approvedAt ?? refund.createdAt).getTime() < threshold) continue;
      const org = refund.organizationId;
      const ctx = systemTenantContext('billing-refund', org, sys.correlationId);
      const priority = PRIORITY[level];
      const hours = Math.round(threshold / 3600_000);
      const id = refund._id.toString();
      const done = await runWithContext(ctx, () =>
        moneyTxn(deps, async (session) => {
          const r = await deps.billing.Refund.updateOne(
            {
              _id: refund._id,
              organizationId: org,
              status: refund.status,
              escalationLevel: trusted({ $not: { $gte: level } }),
            },
            { $set: { escalationLevel: level } },
            { session, timestamps: false },
          );
          if (r.modifiedCount !== 1) return false;
          await deps.billing.ReconciliationCase.updateOne(
            { dedupKey: `refund_stuck:${id}` },
            {
              $setOnInsert: {
                kind: 'refund_stuck',
                organizationId: org,
                refs: { refundId: id },
                status: 'open',
                openedBy: 'monitor',
              },
              $set: { priority },
              $push: {
                notes: {
                  at: now,
                  by: 'system',
                  text: `Unresolved for more than ${hours} hours (state: ${refund.status}). Priority: ${priority}.`,
                },
              },
            },
            { upsert: true, session },
          );
          await recordReconciliation(
            deps,
            {
              organizationId: org,
              kind: 'refund',
              id: refund._id,
              via: 'monitor',
              outcome: `escalated_${priority}`,
            },
            session,
          );
          await platformAudit(
            deps,
            ctx,
            {
              organizationId: org,
              action: 'billing.refund_escalated',
              target: { kind: 'refund', id },
              diff: { priority, hours, status: refund.status },
            },
            session,
          );
          if (level >= 2) await notify?.(session, { refundId: id, priority, hours });
          return true;
        }),
      ).catch((err: unknown) => {
        // One failing record must not block the others (R52).
        deps.log?.warn({ refundId: id, err: (err as Error).name }, 'refund escalation failed');
        return false;
      });
      if (done) escalated++;
    }
  }
  return escalated;
}

export async function monitorRefunds(
  deps: BillingDeps,
  notify?: NotifyEscalation,
  limit = 50,
): Promise<{ adopted: number; escalated: number }> {
  const correlationId = `refund-monitor:${deps.now().getTime()}`;
  const sys: RequestContext = { actor: { kind: 'system', job: 'scheduler' }, correlationId };
  const adopted = await adoptUnsubmitted(deps, sys, limit);
  const escalated = await escalate(deps, sys, notify, limit);
  return { adopted, escalated };
}

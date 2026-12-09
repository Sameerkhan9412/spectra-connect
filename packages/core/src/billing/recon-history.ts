import type { ClientSession, Types } from 'mongoose';
import { runWithContext, systemTenantContext } from '../context';
import type { BillingDeps } from './wallet';

/** Appends one row of reconciliation history (R52, R53). IDs, outcomes and amounts only. */
export async function recordReconciliation(
  deps: BillingDeps,
  ev: {
    organizationId: Types.ObjectId;
    kind: 'refund' | 'order';
    id: Types.ObjectId;
    via: string;
    outcome: string;
    detail?: string;
  },
  session?: ClientSession,
): Promise<void> {
  const ctx = systemTenantContext(
    'reconciliation-run',
    ev.organizationId,
    `history:${ev.id.toString()}`,
  );
  await runWithContext(ctx, () =>
    deps.billing.ReconciliationEvent.create(
      [
        {
          organizationId: ev.organizationId,
          subject: { kind: ev.kind, id: ev.id.toString() },
          at: deps.now(),
          via: ev.via,
          outcome: ev.outcome,
          ...(ev.detail ? { detail: ev.detail.slice(0, 300) } : {}),
        },
      ],
      session ? { session } : {},
    ),
  );
}

/**
 * Records a poll outcome only when it differs from the last one stored on the record, so repeated
 * identical polls do not grow the history.
 */
export async function recordOutcomeChange(
  deps: BillingDeps,
  subject: {
    kind: 'refund' | 'order';
    id: Types.ObjectId;
    organizationId: Types.ObjectId;
    lastOutcome?: string;
  },
  via: string,
  outcome: string,
  detail?: string,
): Promise<void> {
  if (subject.lastOutcome === outcome) return;
  const model = subject.kind === 'refund' ? deps.billing.Refund : deps.billing.PaymentOrder;
  const ctx = systemTenantContext(
    'reconciliation-run',
    subject.organizationId,
    `history:${subject.id.toString()}`,
  );
  await runWithContext(ctx, () =>
    (model as typeof deps.billing.Refund).updateOne(
      { _id: subject.id, organizationId: subject.organizationId },
      { $set: { lastOutcome: outcome } },
      { timestamps: false },
    ),
  );
  subject.lastOutcome = outcome;
  await recordReconciliation(deps, {
    organizationId: subject.organizationId,
    kind: subject.kind,
    id: subject.id,
    via,
    outcome,
    ...(detail ? { detail } : {}),
  });
}

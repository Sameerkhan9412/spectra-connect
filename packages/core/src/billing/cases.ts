import type { ClientSession, Types } from 'mongoose';
import type { BillingDeps } from './wallet';

/** Opens (or finds) a reconciliation case; never throws on a duplicate. */
export async function openCase(
  deps: BillingDeps,
  c: {
    kind: string;
    dedupKey: string;
    organizationId?: Types.ObjectId;
    refs: Record<string, string>;
    expected?: string;
    actual?: string;
    openedBy: string;
  },
  session?: ClientSession,
): Promise<void> {
  await deps.billing.ReconciliationCase.updateOne(
    { dedupKey: c.dedupKey },
    {
      $setOnInsert: {
        kind: c.kind,
        ...(c.organizationId ? { organizationId: c.organizationId } : {}),
        refs: c.refs,
        ...(c.expected ? { expected: c.expected } : {}),
        ...(c.actual ? { actual: c.actual } : {}),
        status: 'open',
        notes: [],
        openedBy: c.openedBy,
      },
    },
    { upsert: true, ...(session ? { session } : {}) },
  );
  deps.log?.warn({ kind: c.kind, dedupKey: c.dedupKey }, 'reconciliation case opened');
}

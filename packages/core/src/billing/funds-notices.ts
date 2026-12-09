import type { ClientSession, Types } from 'mongoose';
import type { OutboxModel } from '../jobs/outbox';
import { queueNotice } from '../notifications/service';

/**
 * Customer notices about held funds (D-078). Only abnormal holds raise them: an uncertain send, a
 * refund under review or older than the configured age. Normal short-lived reservations never do.
 */
export type FundsEvent =
  | 'funds_held_long'
  | 'funds_investigation'
  | 'funds_charged'
  | 'funds_released'
  | 'discrepancy_resolved';

/**
 * One notice per event, subject and day: a campaign with many affected messages produces one
 * notice, not one per message. The billing page lists the items. Queued in the caller's
 * transaction.
 */
export async function queueFundsNotice(
  outbox: OutboxModel,
  session: ClientSession | null,
  ev: {
    organizationId: Types.ObjectId;
    event: FundsEvent;
    /** What the notice is about, e.g. `campaign:<id>`, `messages`, `refund:<id>`. */
    subjectKey: string;
    subject: 'campaign messages' | 'messages' | 'a refund';
  },
  now: Date,
): Promise<void> {
  const day = now.toISOString().slice(0, 10);
  await queueNotice(
    outbox,
    session,
    {
      organizationId: ev.organizationId,
      kind: ev.event,
      data: { subject: ev.subject },
      dedupKey: `funds:${ev.event}:${ev.organizationId.toString()}:${ev.subjectKey}:${day}`,
    },
    now,
  );
}

import { enqueue, type OutboxModel } from './outbox';

/**
 * Recurring jobs (BILLING_DESIGN §9). The worker calls this on every loop tick; each job is
 * enqueued once per time bucket (the dedup key includes the bucket), so several workers or
 * restarts never run a bucket twice. MongoDB is the source of truth, as for all outbox work.
 */
const RECURRING: readonly { type: string; everyMs: number }[] = [
  { type: 'campaigns.maintenance', everyMs: 60_000 },
  { type: 'payments.sweep', everyMs: 5 * 60_000 },
  { type: 'media.maintenance', everyMs: 5 * 60_000 },
  { type: 'subscriptions.renewals', everyMs: 60 * 60_000 },
  { type: 'billing.expire_lines', everyMs: 60 * 60_000 },
  { type: 'billing.reconcile', everyMs: 24 * 60 * 60_000 },
  { type: 'admin.expire_requests', everyMs: 10 * 60_000 },
];

export async function scheduleRecurringJobs(outbox: OutboxModel, now: Date): Promise<void> {
  for (const job of RECURRING) {
    const bucket = Math.floor(now.getTime() / job.everyMs);
    await enqueue(
      outbox,
      null,
      { type: job.type, dedupKey: `cron:${job.type}:${bucket}`, payload: { bucket } },
      now,
    );
  }
}

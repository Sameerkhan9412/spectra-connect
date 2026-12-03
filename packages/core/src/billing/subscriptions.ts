import { isDuplicateKeyError, trusted } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import { defineStateMachine } from '@spectra/shared-types';
import type { ClientSession, Types } from 'mongoose';
import { recordAudit } from '../audit';
import { assertCan } from '../authz/policy';
import {
  currentContext,
  runWithContext,
  systemTenantContext,
  type RequestContext,
} from '../context';
import { enqueue } from '../jobs/outbox';
import {
  SUBSCRIPTION_STATUSES,
  type PaymentOrderDoc,
  type PlanDoc,
  type SubscriptionDoc,
  type SubscriptionStatus,
} from './models';
import { big, type BillingDeps, moneyTxn } from './wallet';

/**
 * Subscriptions (BILL-001/002/004, SM-004, ADR-009: per-period orders). Subscription money never
 * touches the wallet (BILL-004). A daily-or-more-often renewal job moves subscriptions through
 * SM-004: reminders 7/3/1 days before the period ends, past_due at the end (7-day grace, U-05,
 * D-027), suspended after grace; a cancelled subscription ends at period end and blocks new
 * wallet reservations (BILL-028).
 */

export const subscriptionSM = defineStateMachine({
  name: 'Subscription',
  states: SUBSCRIPTION_STATUSES,
  transitions: {
    pending_payment: ['active', 'cancelled'],
    active: ['active', 'past_due', 'cancelled'],
    past_due: ['active', 'suspended', 'cancelled'],
    suspended: ['active', 'cancelled'],
  },
});

export const GRACE_MS = 7 * 24 * 3600 * 1000; // U-05 provisional (D-027)
const REMINDER_DAYS = [7, 3, 1];
const DEFAULT_PLAN = 'standard';

/** Adds one calendar month in UTC, clamping to the month's last day (31 Jan → 28/29 Feb). */
export function addMonth(d: Date): Date {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      y,
      m,
      Math.min(d.getUTCDate(), last),
      d.getUTCHours(),
      d.getUTCMinutes(),
      d.getUTCSeconds(),
    ),
  );
}

/**
 * The R1 plan (BILL-001). Plans are managed by platform admins (5i); until then the configured
 * plan is created on first use and marked provisional (price PROVISIONAL, GST-exclusive). Quotas
 * other than contacts (CRM-014 default) are PLACEHOLDER (0 = not enforced yet).
 */
export async function ensureDefaultPlan(deps: BillingDeps): Promise<PlanDoc> {
  const found = await deps.billing.Plan.findOne({ code: DEFAULT_PLAN, status: 'active' })
    .sort({ version: -1 })
    .lean();
  if (found) return found;
  try {
    await deps.billing.Plan.create([
      {
        code: DEFAULT_PLAN,
        version: 1,
        name: 'Standard',
        pricePaise: deps.config.planPricePaise,
        period: 'month',
        quotas: { users: 0, contacts: 10_000, numbers: 0 },
        status: 'active',
        provisional: true,
      },
    ]);
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
  }
  return (await deps.billing.Plan.findOne({ code: DEFAULT_PLAN, status: 'active' })
    .sort({ version: -1 })
    .lean())!;
}

const LIVE = ['pending_payment', 'active', 'past_due', 'suspended'] as const;

export async function findLiveSubscription(deps: BillingDeps, organizationId: Types.ObjectId) {
  return deps.billing.Subscription.findOne({
    organizationId,
    status: trusted({ $in: LIVE }) as unknown as SubscriptionStatus,
  }).lean();
}

/** The organization's live subscription, created as pending_payment on first use (T1). */
export async function ensureSubscription(
  deps: BillingDeps,
  organizationId: Types.ObjectId,
): Promise<SubscriptionDoc> {
  const live = await findLiveSubscription(deps, organizationId);
  if (live) return live;
  const plan = await ensureDefaultPlan(deps);
  try {
    await deps.billing.Subscription.create([
      {
        organizationId,
        planId: plan._id,
        planCode: plan.code,
        pricePaise: big(plan.pricePaise),
        status: 'pending_payment',
        cancelAtPeriodEnd: false,
        remindersSent: [],
      },
    ]);
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
  }
  return (await findLiveSubscription(deps, organizationId))!;
}

/** Inside the credit transaction (T6) for a subscription order: start or extend a period. */
export async function activateSubscriptionPeriod(
  deps: BillingDeps,
  session: ClientSession,
  order: PaymentOrderDoc,
  ctx: RequestContext,
): Promise<void> {
  const org = order.organizationId;
  const sub = order.subscriptionId
    ? await deps.billing.Subscription.findOne(
        { _id: order.subscriptionId, organizationId: org },
        null,
        { session },
      ).lean()
    : null;
  const now = deps.now();
  if (!sub || sub.status === 'cancelled') {
    // Paid for a subscription that ended meanwhile: no activation; refund via the audited workflow.
    await deps.billing.ReconciliationCase.updateOne(
      { dedupKey: `payment_for_cancelled_subscription:${order._id.toString()}` },
      {
        $setOnInsert: {
          kind: 'payment_for_cancelled_subscription',
          organizationId: org,
          refs: { orderId: order._id.toString() },
          status: 'open',
          notes: [],
          openedBy: 'billing-credit',
        },
      },
      { upsert: true, session },
    );
    return;
  }
  subscriptionSM.assertTransition(sub.status, 'active');
  // Renewals continue from the current period end (no gap, no double period); a first payment or
  // a payment after suspension starts now.
  const continues =
    (sub.status === 'active' || sub.status === 'past_due') && sub.currentPeriodEnd !== undefined;
  const start = continues ? sub.currentPeriodEnd! : now;
  const end = addMonth(start);
  const res = await deps.billing.Subscription.updateOne(
    { _id: sub._id, organizationId: org, version: sub.version },
    {
      $set: {
        status: 'active',
        currentPeriodStart: start,
        currentPeriodEnd: end,
        remindersSent: [],
      },
      $unset: { graceEndsAt: '' },
      $inc: { version: 1 },
    },
    { session },
  );
  if (res.modifiedCount !== 1) throw new AppError('CONFLICT', 'subscription changed concurrently');
  await recordAudit(
    deps.core,
    ctx,
    {
      action: 'subscription.activated',
      target: { kind: 'subscription', id: sub._id.toString() },
      diff: { from: sub.status, to: 'active', periodEnd: end.toISOString() },
    },
    session,
    now,
  );
}

export function subscriptionView(s: SubscriptionDoc, now: Date) {
  return {
    id: s._id.toString(),
    planCode: s.planCode,
    pricePaise: big(s.pricePaise).toString(),
    status: s.status,
    currentPeriodStart: s.currentPeriodStart?.toISOString() ?? null,
    currentPeriodEnd: s.currentPeriodEnd?.toISOString() ?? null,
    graceEndsAt: s.graceEndsAt?.toISOString() ?? null,
    cancelAtPeriodEnd: s.cancelAtPeriodEnd,
    /** BR-011: sending allowed only while active or past_due within grace. */
    sendingAllowed:
      s.status === 'active' ||
      (s.status === 'past_due' && !!s.graceEndsAt && s.graceEndsAt.getTime() > now.getTime()),
  };
}

export async function getSubscription(deps: BillingDeps) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'subscription.view');
  const sub = await ensureSubscription(deps, tenant.organizationId);
  const plan = await deps.billing.Plan.findById(sub.planId).lean();
  return {
    ...subscriptionView(sub, deps.now()),
    planName: plan?.name ?? sub.planCode,
    planProvisional: plan?.provisional ?? false,
  };
}

/** SM-004: owner cancels (re-auth). Effective at period end; immediate when nothing is running. */
export async function cancelSubscription(deps: BillingDeps) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'subscription.cancel', { reauth: true, now: deps.now() });
  const sub = await findLiveSubscription(deps, tenant.organizationId);
  if (!sub) throw new AppError('NOT_FOUND', 'No active subscription');
  if (sub.cancelAtPeriodEnd) return { cancelled: true, effective: 'period_end' as const };
  // 5e-B09: past_due has no paid period left to finish, so it ends now as well (BILL-028).
  const immediate =
    sub.status === 'pending_payment' || sub.status === 'suspended' || sub.status === 'past_due';
  const now = deps.now();
  await moneyTxn(deps, async (session) => {
    const res = await deps.billing.Subscription.updateOne(
      { _id: sub._id, organizationId: tenant.organizationId, version: sub.version },
      immediate
        ? { $set: { status: 'cancelled', cancelAtPeriodEnd: true }, $inc: { version: 1 } }
        : { $set: { cancelAtPeriodEnd: true }, $inc: { version: 1 } },
      { session },
    );
    if (res.modifiedCount !== 1) throw new AppError('CONFLICT', 'Subscription changed; reload');
    if (immediate) {
      await deps.billing.Wallet.updateOne(
        { organizationId: tenant.organizationId },
        { $set: { reservationsBlocked: true } },
        { session },
      );
    }
    await recordAudit(
      deps.core,
      ctx!,
      {
        action: 'subscription.cancel_requested',
        target: { kind: 'subscription', id: sub._id.toString() },
        diff: { status: sub.status, effective: immediate ? 'now' : 'period_end' },
      },
      session,
      now,
    );
  });
  return { cancelled: true, effective: immediate ? ('now' as const) : ('period_end' as const) };
}

/** Renewal job (scheduler, idempotent): transitions and reminders. */
export async function runSubscriptionRenewals(deps: BillingDeps, limit = 500) {
  const now = deps.now();
  const correlationId = `renewals:${now.getTime()}`;
  const sys: RequestContext = { actor: { kind: 'system', job: 'scheduler' }, correlationId };
  const horizon = new Date(now.getTime() + Math.max(...REMINDER_DAYS) * 24 * 3600 * 1000);
  // 5e-B09: due transitions are fetched first, oldest first, so subscriptions that only need a
  // reminder can never crowd out lapsed ones.
  const find = (filter: Record<string, unknown>, sort: Record<string, 1>) =>
    runWithContext(sys, () =>
      deps.billing.Subscription.find(filter)
        .setOptions({ crossTenant: 'subscription renewals' })
        .sort(sort)
        .limit(limit)
        .lean(),
    );
  const due = [
    ...(await find(
      { status: 'active', currentPeriodEnd: trusted({ $lte: now }) },
      { currentPeriodEnd: 1 },
    )),
    ...(await find(
      { status: 'past_due', graceEndsAt: trusted({ $lte: now }) },
      { graceEndsAt: 1 },
    )),
  ];
  const reminders = await find(
    {
      status: 'active',
      cancelAtPeriodEnd: false,
      currentPeriodEnd: trusted({ $gt: now, $lte: horizon }),
    },
    { currentPeriodEnd: 1 },
  );
  const candidates = [...due, ...reminders];
  const counts = { past_due: 0, suspended: 0, cancelled: 0, reminders: 0 };
  for (const sub of candidates) {
    const ctx = systemTenantContext('subscription-renewal', sub.organizationId, correlationId);
    await runWithContext(ctx, () =>
      moneyTxn(deps, async (session) => {
        const fresh = await deps.billing.Subscription.findOne(
          { _id: sub._id, organizationId: sub.organizationId, version: sub.version },
          null,
          { session },
        ).lean();
        if (!fresh) return; // changed meanwhile; next run sees the new state
        let to: SubscriptionStatus | null = null;
        const set: Record<string, unknown> = {};
        if (fresh.status === 'active' && fresh.currentPeriodEnd && fresh.currentPeriodEnd <= now) {
          if (fresh.cancelAtPeriodEnd) {
            to = 'cancelled';
          } else {
            to = 'past_due';
            set.graceEndsAt = new Date(fresh.currentPeriodEnd.getTime() + GRACE_MS);
          }
        } else if (fresh.status === 'past_due' && fresh.graceEndsAt && fresh.graceEndsAt <= now) {
          to = 'suspended';
        }
        if (to) {
          subscriptionSM.assertTransition(fresh.status, to);
          await deps.billing.Subscription.updateOne(
            { _id: fresh._id, organizationId: fresh.organizationId, version: fresh.version },
            { $set: { status: to, ...set }, $inc: { version: 1 } },
            { session },
          );
          if (to === 'cancelled') {
            await deps.billing.Wallet.updateOne(
              { organizationId: fresh.organizationId },
              { $set: { reservationsBlocked: true } },
              { session },
            );
          }
          counts[to]++;
          await recordAudit(
            deps.core,
            ctx,
            {
              action: `subscription.${to}`,
              target: { kind: 'subscription', id: fresh._id.toString() },
              diff: { from: fresh.status, to },
            },
            session,
            now,
          );
          await enqueue(
            deps.outbox,
            session,
            {
              type: 'billing.notify',
              organizationId: fresh.organizationId,
              dedupKey: `sub:${fresh._id.toString()}:${to}:${fresh.version}`,
              payload: {
                organizationId: fresh.organizationId.toString(),
                kind: `subscription_${to}`,
              },
            },
            now,
          );
          return;
        }
        if (fresh.status === 'active' && !fresh.cancelAtPeriodEnd && fresh.currentPeriodEnd) {
          const daysLeft = Math.ceil(
            (fresh.currentPeriodEnd.getTime() - now.getTime()) / 86_400_000,
          );
          const due = REMINDER_DAYS.find(
            (d) =>
              daysLeft <= d &&
              !fresh.remindersSent.includes(`${fresh.currentPeriodEnd!.toISOString()}:${d}`),
          );
          if (due !== undefined) {
            await deps.billing.Subscription.updateOne(
              { _id: fresh._id, organizationId: fresh.organizationId, version: fresh.version },
              {
                $push: { remindersSent: `${fresh.currentPeriodEnd.toISOString()}:${due}` },
                $inc: { version: 1 },
              },
              { session },
            );
            await enqueue(
              deps.outbox,
              session,
              {
                type: 'billing.notify',
                organizationId: fresh.organizationId,
                dedupKey: `sub-reminder:${fresh._id.toString()}:${fresh.currentPeriodEnd.toISOString()}:${due}`,
                payload: {
                  organizationId: fresh.organizationId.toString(),
                  kind: 'subscription_renewal_reminder',
                  days: due,
                },
              },
              now,
            );
            counts.reminders++;
          }
        }
      }),
    );
  }
  return counts;
}

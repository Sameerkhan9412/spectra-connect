import { isDuplicateKeyError, trusted, withTxn } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import { Types } from 'mongoose';
import { z } from 'zod';
import { recordAudit } from '../audit';
import { adminTenantContext, assertPlatformAdmin, platformAudit } from '../billing/admin';
import { queueFundsNotice } from '../billing/funds-notices';
import type { ReconciliationCaseDoc } from '../billing/models';
import {
  applyMismatchInTxn,
  assertNeverSent,
  mismatchEffect,
  readMismatchEvidence,
  type MismatchEvidence,
} from '../billing/refund-resolution';
import { orderOf, releaseRefundInTxn } from '../billing/refunds';
import { big, isLedgerReplay, moneyTxn } from '../billing/wallet';
import { currentContext, runWithContext, type RequestContext } from '../context';
import { queueAccountEmail } from '../notifications/service';
import type { MoneyDecisionDoc } from './models';
import { closeUnknownLineInTxn, isPlatformAdmin, type AdminDeps } from './service';

/**
 * Two-person money decisions (R51, R52, 6c-S09; D-078).
 *
 * Request: one administrator (MFA + re-authentication) gives a support ticket reference, a reason
 * and the evidence. Approval: a different administrator (MFA + re-authentication) checks it. Refund
 * evidence is read from the payment provider by the server both times; amounts are computed, never
 * typed. A message charge needs a recorded Meta status; a missing status is not evidence. Money
 * moves only at approval, in one transaction with the audit records and the case.
 */

/**
 * Support ticket references look like `SUP-1234`. No ticket system is connected, so only the form
 * is checked; the approver checks the ticket itself. [CONFIRM WITH CLIENT]
 */
export const SUPPORT_TICKET_PATTERN = /^[A-Za-z]{2,10}-\d{1,12}$/;

export const EVIDENCE_SOURCES = {
  meta_business_manager: 'Meta Business Manager record',
  meta_support_reply: 'Written reply from Meta support',
  meta_billing_report: 'Meta billing or usage report',
} as const;
export type EvidenceSource = keyof typeof EVIDENCE_SOURCES;
export const PROVIDER_STATUSES = ['delivered', 'read', 'billed'] as const;

const oid = z
  .string()
  .refine((v) => Types.ObjectId.isValid(v), 'Invalid ID')
  .transform((v) => new Types.ObjectId(v));
const ticket = z
  .string()
  .trim()
  .regex(SUPPORT_TICKET_PATTERN, 'Give a support ticket reference like SUP-1234');
const why = z.string().trim().min(10, 'Explain the decision (at least 10 characters)').max(1000);

const requestInput = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.enum(['refund_mismatch', 'refund_release_unsent']),
    caseId: oid,
    ticketRef: ticket,
    reason: why,
  }),
  z.strictObject({
    kind: z.literal('uncertain_send_charge'),
    caseId: oid,
    ticketRef: ticket,
    reason: why,
    evidenceSource: z.enum(
      Object.keys(EVIDENCE_SOURCES) as [EvidenceSource, ...EvidenceSource[]],
      'Choose where the evidence comes from',
    ),
    evidenceRef: z.string().trim().min(3, 'Say where the evidence is kept').max(120),
    providerStatus: z.enum(PROVIDER_STATUSES, 'Meta must show delivered, read or billed'),
    observedAt: z.iso.date('Give the date shown in the evidence'),
  }),
]);

const decideInput = z.strictObject({
  decisionId: oid,
  approve: z.boolean(),
  reason: z.string().trim().min(5, 'Give a reason (at least 5 characters)').max(500),
  /** The approver confirms they looked at the evidence themselves. */
  evidenceChecked: z.boolean().default(false),
});

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw new AppError('VALIDATION_FAILED', r.error.issues[0]?.message ?? 'Invalid input', {
      issues: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return r.data;
}

function adminCtx(deps: AdminDeps) {
  const ctx = currentContext();
  const admin = assertPlatformAdmin(ctx, { reauth: true, now: deps.now() });
  return { ctx: ctx!, admin };
}

const CASE_KINDS: Record<MoneyDecisionDoc['kind'], readonly string[]> = {
  refund_mismatch: ['refund_amount_mismatch'],
  refund_release_unsent: ['refund_stuck', 'refund_submit_ambiguous'],
  uncertain_send_charge: ['unknown_outcome_escalated'],
};

async function loadCase(deps: AdminDeps, caseId: Types.ObjectId) {
  return deps.billing.billing.ReconciliationCase.findOne({ _id: caseId } as never)
    .setOptions({ crossTenant: 'admin money decision' })
    .lean();
}

/** The refund and payment behind a refund case, read inside that organization's scope. */
async function loadRefund(deps: AdminDeps, ctx: RequestContext, c: ReconciliationCaseDoc) {
  const org = c.organizationId!;
  const id = c.refs.refundId;
  if (!id || !/^[0-9a-f]{24}$/.test(id))
    throw new AppError('CONFLICT', 'Case references are incomplete');
  return runWithContext(adminTenantContext(ctx, org), async () => {
    const refund = await deps.billing.billing.Refund.findOne({
      _id: new Types.ObjectId(id),
      organizationId: org,
    }).lean();
    const payment = refund
      ? await deps.billing.billing.Payment.findOne({
          _id: refund.paymentId,
          organizationId: org,
        }).lean()
      : null;
    if (!refund || !payment) throw new AppError('NOT_FOUND', 'Refund not found');
    const order = await orderOf(deps.billing, payment);
    return { refund, payment, order };
  });
}

const startOfUtcDay = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());

/** The held message behind an uncertain-send case: id, price and send time, read in its tenant. */
async function uncertainLine(deps: AdminDeps, ctx: RequestContext, c: ReconciliationCaseDoc) {
  const org = c.organizationId!;
  return runWithContext(adminTenantContext(ctx, org), async () => {
    const incomplete = () => new AppError('CONFLICT', 'Case references are incomplete');
    let amount: bigint;
    let messageId: string | undefined;
    if (c.refs.recipientId) {
      if (!/^[0-9a-f]{24}$/.test(c.refs.recipientId)) throw incomplete();
      const rec = await deps.campaigns.campaigns.CampaignRecipient.findOne({
        _id: new Types.ObjectId(c.refs.recipientId),
        organizationId: org,
      }).lean();
      if (!rec?.messageId) throw incomplete();
      amount = big(rec.line.amountPaise);
      messageId = rec.messageId.toString();
    } else {
      const rid = c.refs.reservationId;
      if (!rid || !/^[0-9a-f]{24}$/.test(rid)) throw incomplete();
      const res = await deps.billing.billing.Reservation.findOne({
        _id: new Types.ObjectId(rid),
        organizationId: org,
      }).lean();
      if (!res?.line || res.ref.kind !== 'message') throw incomplete();
      amount = big(res.line.amountPaise ?? 0n);
      messageId = res.ref.id;
    }
    if (!/^[0-9a-f]{24}$/.test(messageId)) throw incomplete();
    const msg = await deps.campaigns.campaigns.Message.findOne({
      _id: new Types.ObjectId(messageId),
      organizationId: org,
    }).lean();
    // The first recorded status time is when the platform handled the message.
    const first = msg?.statusHistory?.map((h) => h.at.getTime()).sort((x, y) => x - y)[0];
    return {
      amountPaise: amount,
      messageId,
      messageCreatedAt: first !== undefined ? new Date(first) : msg?.createdAt,
    };
  });
}

const evidenceOf = (e: MismatchEvidence) => ({
  providerRefundId: e.providerRefundId,
  providerStatus: e.providerStatus,
  providerAmountPaise: e.providerAmountPaise.toString(),
});

/** Evidence and effect for a request, read from our records and the provider. */
async function build(
  deps: AdminDeps,
  ctx: RequestContext,
  c: ReconciliationCaseDoc,
  d: z.infer<typeof requestInput>,
): Promise<{ evidence: Record<string, string>; effect: Record<string, string> }> {
  if (d.kind === 'uncertain_send_charge') {
    // The evidence date is a calendar date; allow the furthest-ahead time zone (UTC+14) so that
    // "today" is accepted everywhere, and refuse anything before the message existed.
    const observed = new Date(`${d.observedAt}T00:00:00Z`).getTime();
    if (observed > deps.now().getTime() + 14 * 3600_000) {
      throw new AppError('VALIDATION_FAILED', 'The evidence date is in the future');
    }
    const line = await uncertainLine(deps, ctx, c);
    if (line.messageCreatedAt && observed < startOfUtcDay(line.messageCreatedAt)) {
      throw new AppError('VALIDATION_FAILED', 'The evidence is dated before the message was sent');
    }
    return {
      evidence: {
        source: d.evidenceSource,
        reference: d.evidenceRef,
        providerStatus: d.providerStatus,
        observedAt: d.observedAt,
        caseId: c._id.toString(),
        messageId: line.messageId,
        amountPaise: line.amountPaise.toString(),
      },
      effect: {
        action: 'Charge the held message at its recorded price',
        chargePaise: line.amountPaise.toString(),
      },
    };
  }
  const { refund, payment, order } = await loadRefund(deps, ctx, c);
  const tctx = adminTenantContext(ctx, c.organizationId!);
  if (d.kind === 'refund_release_unsent') {
    await runWithContext(tctx, () => assertNeverSent(deps.billing, refund, payment));
    return {
      evidence: {
        providerRefunds: 'none with our reference',
        checkedAt: deps.now().toISOString(),
      },
      effect: {
        action: 'Release the whole hold to the available balance',
        releasePaise: big(refund.walletAmountPaise).toString(),
      },
    };
  }
  const evidence = await runWithContext(tctx, () =>
    readMismatchEvidence(deps.billing, refund, payment),
  );
  let effect: Record<string, string>;
  if (evidence.providerStatus === 'failed') {
    effect = {
      action: 'The provider says the refund failed: release the hold',
      releasePaise: big(refund.walletAmountPaise).toString(),
    };
  } else {
    const e = mismatchEffect(refund, order, payment, evidence.providerAmountPaise);
    effect = {
      action: 'Settle to the amount the provider refunded',
      walletDebitPaise: e.walletDebitPaise.toString(),
      releasePaise: e.releasePaise.toString(),
      extraDebitPaise: e.extraDebitPaise.toString(),
    };
  }
  return {
    evidence: {
      ...evidenceOf(evidence),
      expectedProviderPaise: big(refund.providerAmountPaise).toString(),
      requestedWalletPaise: big(refund.walletAmountPaise).toString(),
      requestedTaxPaise: big(refund.taxAmountPaise).toString(),
      differencePaise: (evidence.providerAmountPaise - big(refund.providerAmountPaise)).toString(),
    },
    effect,
  };
}

export async function requestMoneyDecision(deps: AdminDeps, input: unknown) {
  const d = parse(requestInput, input);
  const { ctx, admin } = adminCtx(deps);
  const c = await loadCase(deps, d.caseId);
  if (!c || !c.organizationId || !CASE_KINDS[d.kind].includes(c.kind)) {
    throw new AppError('NOT_FOUND', 'No case of this kind');
  }
  if (c.status !== 'open') throw new AppError('CONFLICT', 'This case is already resolved');
  const org = c.organizationId;
  const { evidence, effect } = await build(deps, ctx, c, d);
  const now = deps.now();
  const id = new Types.ObjectId();
  const others = (
    await deps.admin.PlatformAdmin.find({ status: 'active' }, { userId: 1 }).lean()
  ).filter((a) => a.userId !== admin.userId);
  const tctx = adminTenantContext(ctx, org);
  try {
    await runWithContext(tctx, () =>
      withTxn(deps.conn, async (session) => {
        await deps.admin.MoneyDecision.create(
          [
            {
              _id: id,
              kind: d.kind,
              caseId: c._id,
              organizationId: org,
              ticketRef: d.ticketRef,
              reason: d.reason,
              evidence,
              effect,
              status: 'pending_approval',
              activeKey: c._id.toString(),
              requestedBy: admin.userId,
              requestedAt: now,
              expiresAt: new Date(now.getTime() + deps.adjustmentExpiryMs),
            },
          ],
          { session },
        );
        const event = {
          action: 'billing.money_decision_requested',
          target: { kind: 'money_decision', id: id.toString() },
          diff: { kind: d.kind, ticketRef: d.ticketRef, evidence, effect },
          reason: d.reason,
        };
        await recordAudit(deps.core, tctx, event, session, now);
        await platformAudit(deps.billing, ctx, { ...event, organizationId: org }, session);
        for (const a of others) {
          await queueAccountEmail(
            deps.outbox,
            session,
            {
              userId: a.userId,
              kind: 'admin_decision_pending',
              data: { ticketRef: d.ticketRef },
              dedupKey: `money-decision:${id.toString()}:${a.userId}`,
            },
            now,
          );
        }
      }),
    );
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new AppError('CONFLICT', 'A decision for this case is already waiting for approval');
    }
    throw err;
  }
  return {
    id: id.toString(),
    status: 'pending_approval' as const,
    secondAdminExists: others.length > 0,
  };
}

/** Approve (a different administrator), or reject; the requester may only withdraw. */
export async function decideMoneyDecision(deps: AdminDeps, input: unknown) {
  const d = parse(decideInput, input);
  const { ctx, admin } = adminCtx(deps);
  const m = await deps.admin.MoneyDecision.findById(d.decisionId).lean();
  if (!m || m.status !== 'pending_approval')
    throw new AppError('NOT_FOUND', 'Pending decision not found');
  if (m.expiresAt.getTime() <= deps.now().getTime()) {
    throw new AppError('CONFLICT', 'This request has expired. Submit a new one.');
  }
  const own = m.requestedBy === admin.userId;
  const org = m.organizationId;
  const tctx = adminTenantContext(ctx, org);
  const target = { kind: 'money_decision', id: m._id.toString() };

  if (!d.approve) {
    const status = own ? ('cancelled' as const) : ('rejected' as const);
    await runWithContext(tctx, () =>
      withTxn(deps.conn, async (session) => {
        const now = deps.now();
        const r = await deps.admin.MoneyDecision.updateOne(
          { _id: m._id, status: 'pending_approval' },
          {
            $set: { status, decidedBy: admin.userId, decidedAt: now, decisionReason: d.reason },
            $unset: { activeKey: '' },
          },
          { session },
        );
        if (r.modifiedCount !== 1) throw new AppError('CONFLICT', 'This was already decided');
        const event = {
          action: `billing.money_decision_${status}`,
          target,
          diff: { kind: m.kind, ticketRef: m.ticketRef, requestedBy: m.requestedBy },
          reason: d.reason,
        };
        await recordAudit(deps.core, tctx, event, session, now);
        await platformAudit(deps.billing, ctx, { ...event, organizationId: org }, session);
      }),
    );
    return { status };
  }

  if (own) throw new AppError('FORBIDDEN', 'A second administrator must approve this decision');
  if (!(await isPlatformAdmin(deps, m.requestedBy))) {
    throw new AppError(
      'CONFLICT',
      'The requesting administrator no longer has access. Reject this request.',
    );
  }
  if (!d.evidenceChecked) {
    throw new AppError('VALIDATION_FAILED', 'Confirm that you checked the evidence yourself');
  }
  const c = await loadCase(deps, m.caseId);
  if (!c || c.status !== 'open') {
    throw new AppError('CONFLICT', 'The case is already resolved. Reject this request.');
  }

  // Refund evidence is read from the provider again; it must not have changed since the request.
  let mismatch: MismatchEvidence | undefined;
  let refundId: Types.ObjectId | undefined;
  if (m.kind === 'uncertain_send_charge') {
    const line = await uncertainLine(deps, ctx, c);
    if (
      line.messageId !== m.evidence.messageId ||
      line.amountPaise.toString() !== m.evidence.amountPaise
    ) {
      throw new AppError('CONFLICT', 'The held message changed since the request. Reject it.');
    }
  }
  if (m.kind !== 'uncertain_send_charge') {
    const { refund, payment } = await loadRefund(deps, ctx, c);
    refundId = refund._id;
    if (m.kind === 'refund_mismatch') {
      mismatch = await runWithContext(tctx, () =>
        readMismatchEvidence(deps.billing, refund, payment),
      );
      const seen = evidenceOf(mismatch);
      if (
        seen.providerStatus !== m.evidence.providerStatus ||
        seen.providerAmountPaise !== m.evidence.providerAmountPaise
      ) {
        throw new AppError(
          'CONFLICT',
          'The provider record changed since the request. Reject it and request again.',
        );
      }
    } else {
      await runWithContext(tctx, () => assertNeverSent(deps.billing, refund, payment));
    }
  }

  try {
    await runWithContext(tctx, () =>
      moneyTxn(deps.billing, async (session) => {
        const now = deps.now();
        // One approval only, by someone else, before expiry: enforced by the update itself.
        const r = await deps.admin.MoneyDecision.updateOne(
          {
            _id: m._id,
            status: 'pending_approval',
            requestedBy: trusted({ $ne: admin.userId }),
            expiresAt: trusted({ $gt: now }),
          },
          {
            $set: {
              status: 'applied',
              decidedBy: admin.userId,
              decidedAt: now,
              decisionReason: d.reason,
            },
            $unset: { activeKey: '' },
          },
          { session },
        );
        if (r.modifiedCount !== 1) throw new AppError('CONFLICT', 'This was already decided');
        if (m.kind === 'uncertain_send_charge') {
          await closeUnknownLineInTxn(deps, session, tctx, c, org, 'charge');
        } else if (m.kind === 'refund_mismatch') {
          await applyMismatchInTxn(
            deps.billing,
            session,
            tctx,
            org,
            refundId!,
            mismatch!,
            m.effect,
          );
        } else {
          const refund = await deps.billing.billing.Refund.findOne(
            { _id: refundId!, organizationId: org, status: 'approved' },
            null,
            { session },
          ).lean();
          // No replay may send this refund after the hold is returned: a live job blocks the
          // release, and a dead one is closed so it cannot be replayed (a racing replay makes
          // this transaction conflict and retry).
          const jobKey = `refund-submit:${refundId!.toString()}`;
          const live = await deps.outbox
            .exists({
              dedupKey: jobKey,
              status: trusted({ $in: ['pending', 'dispatched'] }),
            } as never)
            .session(session);
          if (live) throw new AppError('CONFLICT', 'The submit job is active again; reload');
          await deps.outbox.updateOne(
            { dedupKey: jobKey, status: 'dead' } as never,
            { $set: { status: 'done', doneAt: now, lastError: 'closed by release decision' } },
            { session },
          );
          if (
            !refund ||
            refund.providerRefundId ||
            !(await releaseRefundInTxn(
              deps.billing,
              session,
              tctx,
              refund,
              'Never reached the provider',
              'admin',
            ))
          ) {
            throw new AppError('CONFLICT', 'The refund changed; reload');
          }
          await queueFundsNotice(
            deps.outbox,
            session,
            {
              organizationId: org,
              event: 'funds_released',
              subjectKey: `refund:${refund._id.toString()}`,
              subject: 'a refund',
            },
            now,
          );
        }
        const note = `Approved ${m.kind.replace(/_/g, ' ')} (ticket ${m.ticketRef}, requested by ${m.requestedBy}): ${d.reason}`;
        await deps.billing.billing.ReconciliationCase.updateOne(
          { _id: c._id } as never,
          {
            $push: { notes: { at: now, by: admin.userId, text: note.slice(0, 1000) } },
            $set: { status: 'resolved' },
          },
          { session },
        ).setOptions({ crossTenant: 'admin money decision' });
        const event = {
          action:
            m.kind === 'uncertain_send_charge'
              ? 'billing.unknown_outcome_charged'
              : 'billing.money_decision_applied',
          target,
          diff: {
            kind: m.kind,
            ticketRef: m.ticketRef,
            requestedBy: m.requestedBy,
            requestedAt: m.requestedAt.toISOString(),
            approvedBy: admin.userId,
            evidence: m.evidence,
            effect: m.effect,
            caseId: m.caseId.toString(),
          },
          reason: d.reason,
        };
        await recordAudit(deps.core, tctx, event, session, now);
        await platformAudit(deps.billing, ctx, { ...event, organizationId: org }, session);
      }),
    );
  } catch (err) {
    if (isLedgerReplay(err)) throw new AppError('CONFLICT', 'This money change was already made');
    throw err;
  }
  return { status: 'applied' as const };
}

export async function listMoneyDecisions(deps: AdminDeps) {
  const admin = assertPlatformAdmin(currentContext());
  const now = deps.now().getTime();
  const rows = await deps.admin.MoneyDecision.find({}).sort({ requestedAt: -1 }).limit(100).lean();
  return rows.map((m) => {
    const open = m.status === 'pending_approval' && m.expiresAt.getTime() > now;
    return {
      id: m._id.toString(),
      kind: m.kind,
      caseId: m.caseId.toString(),
      organizationId: m.organizationId.toString(),
      ticketRef: m.ticketRef,
      reason: m.reason,
      evidence: m.evidence,
      effect: m.effect,
      status: m.status,
      requestedBy: m.requestedBy,
      requestedAt: m.requestedAt.toISOString(),
      expiresAt: m.expiresAt.toISOString(),
      decidedBy: m.decidedBy ?? null,
      decisionReason: m.decisionReason ?? null,
      canDecide: open && m.requestedBy !== admin.userId,
      canCancel: open && m.requestedBy === admin.userId,
    };
  });
}

/** Expires undecided requests, and closes requests whose case was resolved another way. */
export async function expireMoneyDecisions(deps: AdminDeps, limit = 200): Promise<number> {
  const now = deps.now();
  const ctx: RequestContext = {
    actor: { kind: 'system', job: 'scheduler' },
    correlationId: `money-decision-expiry:${now.getTime()}`,
  };
  const pending = await deps.admin.MoneyDecision.find({ status: 'pending_approval' })
    .sort({ expiresAt: 1 })
    .limit(limit)
    .lean();
  let n = 0;
  for (const m of pending) {
    const expired = m.expiresAt.getTime() <= now.getTime();
    const c = expired ? null : await loadCase(deps, m.caseId);
    if (!expired && c?.status === 'open') continue;
    const status = expired ? 'expired' : 'superseded';
    const done = await withTxn(deps.conn, async (session) => {
      const r = await deps.admin.MoneyDecision.updateOne(
        { _id: m._id, status: 'pending_approval' },
        {
          $set: {
            status,
            decidedAt: now,
            decisionReason: expired
              ? 'Expired without a decision'
              : 'The case was resolved another way',
          },
          $unset: { activeKey: '' },
        },
        { session },
      );
      if (r.modifiedCount !== 1) return false;
      await platformAudit(
        deps.billing,
        ctx,
        {
          action: `billing.money_decision_${status}`,
          target: { kind: 'money_decision', id: m._id.toString() },
          diff: { kind: m.kind, ticketRef: m.ticketRef },
          organizationId: m.organizationId,
        },
        session,
      );
      return true;
    });
    if (done) n++;
  }
  return n;
}

'use server';

import {
  cancelMfaRecovery,
  confirmEvidenceDeleted,
  createBreakGlassGrant,
  decideMfaEscalation,
  requestMfaEscalation,
  createPricingVersion,
  decideMfaRecovery,
  requestMfaRecovery,
  decideAdjustment,
  decideRefund,
  readTenantContent,
  replayDeadJob,
  requestAdjustment,
  decideMoneyDecision,
  requestMoneyDecision,
  resolveUnknownOutcome,
  revokeBreakGlassGrant,
  runWithContext,
  setFlag,
  setTenantStatus,
  updateCase,
  verifyPricingVersion,
} from '@spectra/core';
import { AppError } from '@spectra/shared-types';
import { revalidatePath } from 'next/cache';
import type { ActionResult } from './actions';
import { getRuntime } from './runtime';
import { getAdminContext } from './session';

/**
 * Platform admin actions (ADMIN-*). Every call re-checks the admin session (MFA, short idle
 * limit); the services check re-auth, reasons and audit. Errors never leak internals.
 */
async function admin<T>(fn: (rt: Awaited<ReturnType<typeof getRuntime>>) => Promise<T>) {
  const r = await getAdminContext();
  // 5i-S14: anyone who is not a signed-in platform admin sees "not found".
  if (r.kind !== 'ready') throw new AppError('NOT_FOUND', 'Not found');
  const rt = await getRuntime();
  return runWithContext(r.ctx, () => fn(rt));
}

async function run(fn: () => Promise<string | void>, path?: string): Promise<ActionResult> {
  try {
    const message = await fn();
    if (path) revalidatePath(path);
    return { ok: true, ...(message ? { message } : {}) };
  } catch (err) {
    if (err instanceof AppError) return { ok: false, code: err.code, message: err.message };
    (await getRuntime()).log.error({ err }, 'admin action failed');
    return { ok: false, code: 'INTERNAL', message: 'Something went wrong. Please try again.' };
  }
}

const s = (fd: FormData, k: string) => {
  const v = fd.get(k);
  return typeof v === 'string' ? v : '';
};

export async function tenantStatusAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    const r = await admin((rt) =>
      setTenantStatus(rt.admin, {
        organizationId: s(fd, 'organizationId'),
        status: s(fd, 'status'),
        reason: s(fd, 'reason'),
      }),
    );
    return r.status === 'suspended'
      ? `Suspended. ${r.pausedCampaigns} campaign(s) paused.`
      : 'Reactivated.';
  }, '/admin/tenants');
}

export async function adjustmentAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    const r = await admin((rt) =>
      requestAdjustment(rt.admin, {
        organizationId: s(fd, 'organizationId'),
        direction: s(fd, 'direction'),
        amountPaise: s(fd, 'amountPaise'),
        reason: s(fd, 'reason'),
        ticketRef: s(fd, 'ticketRef'),
        clientRequestKey: s(fd, 'clientRequestKey'),
      }),
    );
    if (r.duplicate) return 'This adjustment was already submitted.';
    return r.status === 'applied'
      ? r.singleApprover
        ? 'Applied. Flagged: above the dual-approval limit with only one administrator.'
        : 'Applied.'
      : 'Waiting for a second administrator to approve.';
  }, '/admin/billing');
}

export async function decideAdjustmentAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    const r = await admin((rt) =>
      decideAdjustment(rt.admin, {
        adjustmentId: s(fd, 'adjustmentId'),
        approve: s(fd, 'decision') === 'approve',
        reason: s(fd, 'reason'),
      }),
    );
    return r.status === 'applied'
      ? 'Approved and applied.'
      : r.status === 'cancelled'
        ? 'Request withdrawn.'
        : 'Rejected.';
  }, '/admin/billing');
}

export async function decideRefundAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    await admin((rt) =>
      decideRefund(rt.billing, {
        refundId: s(fd, 'refundId'),
        approve: s(fd, 'decision') === 'approve',
        reason: s(fd, 'reason'),
      }),
    );
    return 'Decision recorded.';
  }, '/admin/billing');
}

export async function caseAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    await admin((rt) =>
      updateCase(rt.admin, {
        caseId: s(fd, 'caseId'),
        text: s(fd, 'text'),
        resolve: s(fd, 'resolve') === 'true',
      }),
    );
    return s(fd, 'resolve') === 'true' ? 'Case resolved.' : 'Note added.';
  }, '/admin/cases');
}

/** D-078: first administrator's request for a two-person money decision. Moves no money. */
export async function moneyDecisionRequestAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    const kind = s(fd, 'kind');
    const r = await admin((rt) =>
      requestMoneyDecision(rt.admin, {
        kind,
        caseId: s(fd, 'caseId'),
        ticketRef: s(fd, 'ticketRef'),
        reason: s(fd, 'reason'),
        ...(kind === 'uncertain_send_charge'
          ? {
              evidenceSource: s(fd, 'evidenceSource'),
              evidenceRef: s(fd, 'evidenceRef'),
              providerStatus: s(fd, 'providerStatus'),
              observedAt: s(fd, 'observedAt'),
            }
          : {}),
      }),
    );
    return r.secondAdminExists
      ? 'Request recorded. A second administrator must approve it.'
      : 'Request recorded. There is no second administrator yet, so it cannot be approved.';
  }, '/admin/cases');
}

export async function moneyDecisionDecideAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    const r = await admin((rt) =>
      decideMoneyDecision(rt.admin, {
        decisionId: s(fd, 'decisionId'),
        approve: s(fd, 'decision') === 'approve',
        reason: s(fd, 'reason'),
        evidenceChecked: s(fd, 'evidenceChecked') === 'yes',
      }),
    );
    return r.status === 'applied'
      ? 'Approved and applied. The case is resolved.'
      : r.status === 'cancelled'
        ? 'Request withdrawn.'
        : 'Rejected. No money moved.';
  }, '/admin/cases');
}

/** CR-009 (D-070): release of an escalated unknown outcome. Charging needs two administrators. */
export async function unknownOutcomeAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    const r = await admin((rt) =>
      resolveUnknownOutcome(rt.admin, {
        caseId: s(fd, 'caseId'),
        decision: s(fd, 'decision'),
        reason: s(fd, 'reason'),
      }),
    );
    return r.decision === 'release' ? 'Held amount released. Case resolved.' : 'Done.';
  }, '/admin/cases');
}

export async function flagAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    const v = s(fd, 'enabled');
    await admin((rt) =>
      setFlag(rt.admin, {
        key: s(fd, 'key'),
        scope: s(fd, 'scope'),
        refId: s(fd, 'refId'),
        enabled: v === 'on' ? true : v === 'off' ? false : null,
        reason: s(fd, 'reason'),
      }),
    );
    return 'Saved.';
  }, '/admin/flags');
}

export async function breakGlassAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    await admin((rt) =>
      createBreakGlassGrant(rt.admin, {
        organizationId: s(fd, 'organizationId'),
        scope: s(fd, 'scope'),
        reason: s(fd, 'reason'),
        ticketRef: s(fd, 'ticketRef'),
        minutes: Number(s(fd, 'minutes') || '60'),
      }),
    );
    return 'Access granted. The organization owner has been notified.';
  }, '/admin/tenants');
}

export async function revokeGrantAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    await admin((rt) => revokeBreakGlassGrant(rt.admin, s(fd, 'grantId')));
    return 'Access revoked.';
  }, '/admin/tenants');
}

export async function replayAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    await admin((rt) =>
      replayDeadJob(rt.admin, { eventId: s(fd, 'eventId'), reason: s(fd, 'reason') }),
    );
    return 'Job queued again.';
  }, '/admin');
}

export async function verifyPricingAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    const belowCostReason = s(fd, 'belowCostReason').trim();
    const changeReason = s(fd, 'changeReason').trim();
    const urgentReason = s(fd, 'urgentReason').trim();
    const r = await admin((rt) =>
      verifyPricingVersion(rt.billing, {
        id: s(fd, 'id'),
        ...(belowCostReason ? { belowCostReason } : {}),
        ...(changeReason ? { changeReason } : {}),
        ...(urgentReason ? { urgentReason } : {}),
      }),
    );
    return r.noticeFrom ? 'Verified. Affected customers are being notified.' : 'Verified.';
  }, '/admin/pricing');
}

export type ContentRows = Awaited<ReturnType<typeof readTenantContent>>;

export async function tenantContentAction(
  organizationId: string,
  scope: 'contacts' | 'messages',
): Promise<{ ok: true; value: ContentRows } | { ok: false; message: string }> {
  try {
    return {
      ok: true,
      value: await admin((rt) =>
        readTenantContent(rt.admin, {
          organizationId: typeof organizationId === 'string' ? organizationId : '',
          scope: scope === 'contacts' ? 'contacts' : 'messages',
        }),
      ),
    };
  } catch (err) {
    if (err instanceof AppError) return { ok: false, message: err.message };
    return { ok: false, message: 'Something went wrong. Please try again.' };
  }
}

/**
 * ADMIN-004 (BILL-022): a draft pricing version from official rates. Rates are entered one per
 * line as `category,market,currency,amount,fxRate[,fxSource,fxDate]`; the service validates
 * every value and records the version as a draft until another step verifies it.
 */
export async function createPricingAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    const lines = s(fd, 'rates')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    if (lines.length === 0 || lines.length > 500)
      throw new AppError('VALIDATION_FAILED', 'Enter between 1 and 500 rate lines');
    const rates = lines.map((l) => {
      const [category, market, sourceCurrency, sourceAmount, fxRate, fxSource, fxDate] = l
        .split(',')
        .map((c) => c.trim());
      return {
        category,
        market: (market ?? '').toUpperCase(),
        sourceCurrency: (sourceCurrency ?? '').toUpperCase(),
        sourceAmount,
        fxRate,
        ...(fxSource ? { fxSource } : {}),
        ...(fxDate ? { fxDate } : {}),
      };
    });
    const kind = s(fd, 'scopeKind');
    const refId = s(fd, 'scopeRef').trim();
    const markupType = s(fd, 'markupType');
    const markupValue = s(fd, 'markupValue').trim();
    // 6a-B04: whole numbers only, and an explicit markup type (never a silent default).
    if (markupType !== 'bps' && markupType !== 'fixed')
      throw new AppError('VALIDATION_FAILED', 'Choose a markup type');
    if (!/^[0-9]{1,7}$/.test(markupValue))
      throw new AppError('VALIDATION_FAILED', 'Enter the markup as a whole number');
    const sourceUrl = s(fd, 'sourceUrl').trim();
    const retrievedAt = s(fd, 'retrievedAt').trim();
    const r = await admin((rt) =>
      createPricingVersion(rt.billing, {
        scope: { kind, ...(refId ? { refId } : {}) },
        // The form asks for UTC; a value without a zone is read as UTC, not server time.
        effectiveFrom: /(Z|[+-]\d\d:\d\d)$/.test(s(fd, 'effectiveFrom'))
          ? s(fd, 'effectiveFrom')
          : `${s(fd, 'effectiveFrom')}Z`,
        rates,
        markup:
          markupType === 'bps'
            ? { type: 'bps', bps: Number(markupValue) }
            : { type: 'fixed', paise: markupValue },
        ...(sourceUrl ? { sourceUrl } : {}),
        ...(retrievedAt ? { retrievedAt } : {}),
        synthetic: s(fd, 'synthetic') === 'on',
      }),
    );
    return `Draft created (${r.id}). Check it, then verify it to activate.`;
  }, '/admin/pricing');
}

/** AUTH-012: open an owner two-factor recovery after the documented identity checks. */
export async function mfaRecoveryRequestAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    await admin((rt) =>
      requestMfaRecovery(rt.admin, {
        email: s(fd, 'email'),
        reason: s(fd, 'reason'),
        ticketRef: s(fd, 'ticketRef'),
        identityChecks: fd.getAll('identityChecks').filter((v) => typeof v === 'string'),
        evidenceRef: s(fd, 'evidenceRef'),
      }),
    );
    return 'Request opened. A second administrator must approve it; the owner has been emailed.';
  }, '/admin/recovery');
}

export async function mfaRecoveryDecideAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    const r = await admin((rt) =>
      decideMfaRecovery(rt.admin, {
        id: s(fd, 'id'),
        approve: s(fd, 'decision') === 'approve',
        reason: s(fd, 'reason'),
      }),
    );
    return r.status === 'scheduled'
      ? `Approved. The reset takes effect at ${r.effectiveAt ?? ''} (UTC) unless cancelled.`
      : r.status === 'cancelled'
        ? 'Request withdrawn.'
        : 'Rejected.';
  }, '/admin/recovery');
}

export async function mfaRecoveryCancelAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    await admin((rt) => cancelMfaRecovery(rt.admin, { id: s(fd, 'id'), reason: s(fd, 'reason') }));
    return 'Recovery cancelled. Nothing was changed.';
  }, '/admin/recovery');
}

/** D-065: a one-time exception to the recovery limits, approved by another administrator. */
export async function mfaEscalationRequestAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    await admin((rt) =>
      requestMfaEscalation(rt.admin, {
        email: s(fd, 'email'),
        ticketRef: s(fd, 'ticketRef'),
        reason: s(fd, 'reason'),
      }),
    );
    return 'Escalation requested. Another administrator must approve it.';
  }, '/admin/recovery');
}

export async function mfaEscalationDecideAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    const r = await admin((rt) =>
      decideMfaEscalation(rt.admin, {
        id: s(fd, 'id'),
        approve: s(fd, 'decision') === 'approve',
        reason: s(fd, 'reason'),
      }),
    );
    return r.status === 'approved' ? 'Escalation approved for 24 hours.' : 'Escalation rejected.';
  }, '/admin/recovery');
}

/** D-064: staff confirm the ticket evidence of a closed case was deleted. */
export async function evidenceDeletedAction(_p: ActionResult | null, fd: FormData) {
  return run(async () => {
    await admin((rt) => confirmEvidenceDeleted(rt.admin, { id: s(fd, 'id') }));
    return 'Recorded.';
  }, '/admin/recovery');
}

'use server';

import {
  createBreakGlassGrant,
  decideAdjustment,
  decideRefund,
  readTenantContent,
  replayDeadJob,
  requestAdjustment,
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
    await admin((rt) =>
      verifyPricingVersion(rt.billing, {
        id: s(fd, 'id'),
        ...(belowCostReason ? { belowCostReason } : {}),
      }),
    );
    return 'Verified.';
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

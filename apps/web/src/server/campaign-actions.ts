'use server';

import {
  cancelCampaign,
  createCampaign,
  decideCampaign,
  estimateCampaign,
  getCampaign,
  launchCampaign,
  pauseCampaign,
  resumeCampaign,
  runWithContext,
  submitForApproval,
  takeShared,
  updateCampaign,
  type CampaignView,
  type Estimate,
} from '@spectra/core';
import { AppError } from '@spectra/shared-types';
import { redirect } from 'next/navigation';
import { getRuntime } from './runtime';
import { getRequestContext } from './session';

/** Campaign server actions (CAM-001…008). Every check happens in @spectra/core. */

type Result<T> =
  { ok: true; value: T } | { ok: false; code: string; message: string; shortfallPaise?: string };

async function ready() {
  const r = await getRequestContext();
  if (r.kind !== 'ready') throw new AppError('UNAUTHENTICATED', 'Please sign in again');
  return { r, rt: await getRuntime() };
}

async function attempt<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    // 5f-S11: internal errors never reach the browser (details are logged server-side).
    if (err instanceof AppError && err.code !== 'INTERNAL') {
      const shortfall = err.details?.shortfallPaise;
      return {
        ok: false,
        code: err.code,
        message: err.message,
        ...(typeof shortfall === 'string' ? { shortfallPaise: shortfall } : {}),
      };
    }
    (await getRuntime()).log.error({ err }, 'campaign action failed');
    return { ok: false, code: 'INTERNAL', message: 'Something went wrong. Please try again.' };
  }
}

const id = (v: unknown) => (typeof v === 'string' ? v : '');

/**
 * 5f-S03: audience evaluation is expensive (up to 100,000 contacts); at most 10 estimates or
 * launches per user per minute, shared by all web processes (6c, MongoDB counter, D-074).
 */
async function takeHeavy(rt: Awaited<ReturnType<typeof getRuntime>>, userId: string) {
  const r = await takeShared(rt.limits, `heavy:${userId}`, 10, 60_000, new Date());
  if (!r.allowed) {
    throw new AppError('RATE_LIMITED', 'Too many checks in a short time. Try again in a minute.');
  }
}
const userOf = (ctx: { actor: { kind: string; userId?: string } }) =>
  ctx.actor.kind === 'user' && ctx.actor.userId ? ctx.actor.userId : 'unknown';

export async function createCampaignAction(name: string): Promise<Result<never>> {
  const res = await attempt(async () => {
    const { r, rt } = await ready();
    return runWithContext(r.ctx, () =>
      createCampaign(rt.campaigns, { name: typeof name === 'string' ? name : '' }),
    );
  });
  if (res.ok) redirect(`/app/campaigns/${res.value.id}`);
  return res;
}

export async function saveCampaignAction(campaignId: string, input: unknown) {
  return attempt(async () => {
    const { r, rt } = await ready();
    return runWithContext(r.ctx, () => updateCampaign(rt.campaigns, id(campaignId), input));
  });
}

export async function estimateAction(campaignId: string): Promise<Result<Estimate>> {
  return attempt(async () => {
    const { r, rt } = await ready();
    await takeHeavy(rt, userOf(r.ctx));
    return runWithContext(r.ctx, () => estimateCampaign(rt.campaigns, id(campaignId)));
  });
}

export async function campaignViewAction(campaignId: string): Promise<Result<CampaignView>> {
  return attempt(async () => {
    const { r, rt } = await ready();
    return runWithContext(r.ctx, () => getCampaign(rt.campaigns, id(campaignId)));
  });
}

export async function launchAction(campaignId: string, mode: 'now' | 'schedule', at?: string) {
  return attempt(async () => {
    const { r, rt } = await ready();
    await takeHeavy(rt, userOf(r.ctx));
    return runWithContext(r.ctx, () =>
      launchCampaign(rt.campaigns, id(campaignId), {
        mode: mode === 'schedule' ? 'schedule' : 'now',
        ...(mode === 'schedule' && typeof at === 'string' ? { at, timezone: 'Asia/Kolkata' } : {}),
      }),
    );
  });
}

export async function submitApprovalAction(campaignId: string) {
  return attempt(async () => {
    const { r, rt } = await ready();
    return runWithContext(r.ctx, () => submitForApproval(rt.campaigns, id(campaignId)));
  });
}

export async function decideAction(campaignId: string, approve: boolean, comment: string) {
  return attempt(async () => {
    const { r, rt } = await ready();
    return runWithContext(r.ctx, () =>
      decideCampaign(rt.campaigns, id(campaignId), {
        approve: approve === true,
        ...(typeof comment === 'string' && comment.trim() ? { comment } : {}),
      }),
    );
  });
}

export async function controlAction(
  campaignId: string,
  op: 'pause' | 'resume' | 'cancel',
): Promise<Result<{ status: string }>> {
  return attempt(async () => {
    const { r, rt } = await ready();
    // 5f-S10: only the three known operations.
    if (op !== 'pause' && op !== 'resume' && op !== 'cancel') {
      throw new AppError('VALIDATION_FAILED', 'Unknown operation');
    }
    const cid = id(campaignId);
    return runWithContext(r.ctx, async (): Promise<{ status: string }> => {
      if (op === 'pause') return pauseCampaign(rt.campaigns, cid);
      if (op === 'resume') return resumeCampaign(rt.campaigns, cid);
      return cancelCampaign(rt.campaigns, cid);
    });
  });
}

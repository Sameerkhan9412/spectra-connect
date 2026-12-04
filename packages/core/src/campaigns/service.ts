import { trusted } from '@spectra/database';
import { assertFeature, featureEnabled } from '../admin/flags';
import { defineStateMachine } from '@spectra/shared-types';
import { AppError } from '@spectra/shared-types';
import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { recordAudit } from '../audit';
import { assertCan } from '../authz/policy';
import { priceFromVersion, resolvePricingVersion } from '../billing/pricing';
import { findLiveSubscription, subscriptionView } from '../billing/subscriptions';
import { balancesOf, big, moneyTxn } from '../billing/wallet';
import { currentContext, type RequestContext } from '../context';
import { enqueue } from '../jobs/outbox';
import {
  exclusionFor,
  marketOf,
  resolveAudience,
  resolveVariables,
  suppressedHashes,
  variableCount,
} from './audience';
import type { CampaignDeps } from './deps';
import {
  CAMPAIGN_STATUSES,
  type CampaignDoc,
  type CampaignStatus,
  type ExclusionReason,
} from './models';

/**
 * Campaigns (CAM-001…017, SM-001). Drafts, eligibility and cost estimate, optional approval,
 * launch (202 + queued launch job, BILLING_DESIGN §4.1), scheduling, pause/resume/cancel.
 */

export const campaignSM = defineStateMachine({
  name: 'Campaign',
  states: CAMPAIGN_STATUSES,
  transitions: {
    draft: ['pending_approval', 'scheduled', 'running', 'cancelled'],
    pending_approval: ['approved', 'draft', 'cancelled'],
    approved: ['scheduled', 'running', 'draft', 'cancelled'],
    scheduled: [
      'running',
      'failed_insufficient_funds',
      'failed_missed',
      'cancelled',
      'draft',
      'paused',
    ],
    running: ['paused', 'completed', 'cancelled', 'failed'],
    paused: ['running', 'scheduled', 'failed_missed', 'failed_insufficient_funds', 'cancelled'],
    completed: ['financially_closed'],
    cancelled: ['financially_closed'],
    failed: ['financially_closed'],
  },
});

export const EDITABLE: readonly CampaignStatus[] = [
  'draft',
  'pending_approval',
  'approved',
  'scheduled',
];
export const MIN_LEAD_MS = 5 * 60_000; // CAM-011
export const LATENESS_WINDOW_MS = 60 * 60_000; // FS-33 [PROVISIONAL]

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw new AppError('VALIDATION_FAILED', 'Invalid input', {
      fields: r.error.issues.map((i) => i.path.join('.')),
    });
  }
  return r.data;
}

const objectIdStr = z.string().refine((v) => Types.ObjectId.isValid(v), 'invalid id');
const draftInput = z.strictObject({
  name: z.string().trim().min(1).max(120),
  numberId: objectIdStr.optional(),
  templateId: objectIdStr.optional(),
  audience: z
    .strictObject({
      groupIds: z.array(objectIdStr).max(20).default([]),
      tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
      segmentIds: z.array(objectIdStr).max(20).default([]),
      contactIds: z.array(objectIdStr).max(1000).default([]),
    })
    .default({ groupIds: [], tags: [], segmentIds: [], contactIds: [] }),
  variableMapping: z
    .array(
      z.strictObject({
        source: z.enum(['name', 'email', 'phone', 'custom', 'static']),
        key: z
          .string()
          .regex(/^[a-z][a-z0-9_]{0,39}$/)
          .optional(),
        value: z.string().max(200).optional(),
        fallback: z.string().max(200).optional(),
      }),
    )
    .max(20)
    .default([]),
});

async function loadCampaign(deps: CampaignDeps, organizationId: Types.ObjectId, id: string) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'Campaign not found');
  const c = await deps.campaigns.Campaign.findOne({
    _id: new Types.ObjectId(id),
    organizationId,
  }).lean();
  if (!c) throw new AppError('NOT_FOUND', 'Campaign not found');
  return c;
}

async function approvalRequired(deps: CampaignDeps, organizationId: Types.ObjectId) {
  const org = await deps.core.Organization.findById(organizationId, { settings: 1 }).lean();
  return org?.settings.campaignApprovalRequired ?? false;
}

/** Number and template must belong to the organization (404 otherwise, SEC-001). */
async function checkRefs(
  deps: CampaignDeps,
  organizationId: Types.ObjectId,
  d: { numberId?: string | undefined; templateId?: string | undefined },
) {
  if (d.numberId) {
    const n = await deps.wa.WhatsAppNumber.exists({
      _id: new Types.ObjectId(d.numberId),
      organizationId,
    });
    if (!n) throw new AppError('NOT_FOUND', 'WhatsApp number not found');
  }
  if (d.templateId) {
    const t = await deps.wa.Template.exists({
      _id: new Types.ObjectId(d.templateId),
      organizationId,
    });
    if (!t) throw new AppError('NOT_FOUND', 'Template not found');
  }
}

async function audit(
  deps: CampaignDeps,
  ctx: RequestContext,
  action: string,
  id: Types.ObjectId,
  diff?: Record<string, unknown>,
) {
  await moneyTxn(deps.billing, (session) =>
    recordAudit(
      deps.core,
      ctx,
      { action, target: { kind: 'campaign', id: id.toString() }, ...(diff ? { diff } : {}) },
      session,
      deps.now(),
    ),
  );
}

/** CAM-001: create a draft. */
export async function createCampaign(deps: CampaignDeps, input: unknown) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'campaigns.edit');
  const d = parse(draftInput, input);
  await checkRefs(deps, tenant.organizationId, d);
  const [c] = await deps.campaigns.Campaign.create([
    {
      organizationId: tenant.organizationId,
      name: d.name,
      ...(d.numberId ? { numberId: new Types.ObjectId(d.numberId) } : {}),
      ...(d.templateId ? { templateId: new Types.ObjectId(d.templateId) } : {}),
      audience: d.audience,
      variableMapping: d.variableMapping,
      status: 'draft',
      lineGeneration: 0,
      counters: {},
      createdBy: actor.userId,
    } as Partial<CampaignDoc>,
  ]);
  await audit(deps, ctx!, 'campaign.created', c!._id);
  return { id: c!._id.toString() };
}

/** CAM-001/004, SM-001: edits (autosave). Editing an approved or scheduled campaign returns it to draft. */
export async function updateCampaign(deps: CampaignDeps, id: string, input: unknown) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'campaigns.edit');
  const d = parse(draftInput, input);
  const c = await loadCampaign(deps, tenant.organizationId, id);
  if (!EDITABLE.includes(c.status) || c.launchAttemptId) {
    throw new AppError('INVALID_TRANSITION', 'This campaign can no longer be edited');
  }
  await checkRefs(deps, tenant.organizationId, d);
  // 5f-S09: custom-field variables must name a defined field.
  const keys = d.variableMapping.filter((m) => m.source === 'custom').map((m) => m.key ?? '');
  if (keys.length) {
    const defined = new Set(
      (
        await deps.contacts.contacts.CustomField.find(
          { organizationId: tenant.organizationId },
          { key: 1 },
        ).lean()
      ).map((f) => f.key),
    );
    if (keys.some((k) => !defined.has(k))) {
      throw new AppError('VALIDATION_FAILED', 'Choose a defined custom field', {
        fields: ['variableMapping'],
      });
    }
  }
  const res = await deps.campaigns.Campaign.updateOne(
    {
      _id: c._id,
      organizationId: tenant.organizationId,
      version: c.version,
      launchAttemptId: trusted({ $exists: false }),
    },
    {
      $set: {
        name: d.name,
        audience: d.audience,
        variableMapping: d.variableMapping,
        status: 'draft',
        ...(d.numberId ? { numberId: new Types.ObjectId(d.numberId) } : {}),
        ...(d.templateId ? { templateId: new Types.ObjectId(d.templateId) } : {}),
      },
      $unset: {
        approval: '',
        schedule: '',
        lastLaunchError: '',
        ...(d.numberId ? {} : { numberId: '' }),
        ...(d.templateId ? {} : { templateId: '' }),
      },
      $inc: { version: 1 },
    },
  );
  if (res.modifiedCount !== 1) throw new AppError('CONFLICT', 'The campaign changed; reload');
  return { saved: true, status: 'draft' as const };
}

export interface Estimate {
  total: number;
  selections: number;
  eligible: number;
  excluded: Partial<Record<ExclusionReason, number>>;
  totalPaise: string;
  pricingVersionId: string | null;
  pricingEffectiveFrom: string | null;
  synthetic: boolean;
  category: string | null;
  availablePaise: string;
  shortfallPaise: string;
}

/** Template, number and their sendability for a campaign. */
export async function campaignRefs(
  deps: CampaignDeps,
  c: Pick<CampaignDoc, 'organizationId' | 'numberId' | 'templateId'>,
) {
  const template = c.templateId
    ? await deps.wa.Template.findOne({ _id: c.templateId, organizationId: c.organizationId }).lean()
    : null;
  const number = c.numberId
    ? await deps.wa.WhatsAppNumber.findOne({
        _id: c.numberId,
        organizationId: c.organizationId,
      }).lean()
    : null;
  return {
    template,
    number,
    category: template ? (template.providerCategory ?? template.category) : null,
  };
}

/**
 * CAM-002/003: eligibility breakdown and cost estimate (eligible × price per market from the
 * current verified pricing version). Also used by the launch job to build the snapshot.
 */
export async function evaluateCampaign(deps: CampaignDeps, c: CampaignDoc) {
  const { template, category } = await campaignRefs(deps, c);
  if (!template || !category)
    throw new AppError('VALIDATION_FAILED', 'Choose a template first', { fields: ['templateId'] });
  const count = variableCount(template.definition.body);
  const { contacts, selections } = await resolveAudience(deps, c.organizationId, c.audience);
  const suppressed = await suppressedHashes(deps, c.organizationId, contacts);
  const sub = await findLiveSubscription(deps.billing, c.organizationId);
  const version = await resolvePricingVersion(deps.billing, {
    organizationId: c.organizationId,
    ...(sub ? { planCode: sub.planCode } : {}),
    at: deps.now(),
  });
  const rows = contacts.map((contact) => {
    let reason = exclusionFor(
      contact,
      !!contact.phoneHash && suppressed.has(contact.phoneHash),
      category,
    );
    const variables = reason ? null : resolveVariables(contact, c.variableMapping, count);
    if (!reason && !variables) reason = 'missing_variable';
    let price: ReturnType<typeof priceFromVersion> | null = null;
    const market = contact.phoneE164 ? marketOf(contact.phoneE164) : 'OTHER';
    if (!reason) {
      if (!version) reason = 'no_price';
      else {
        try {
          price = priceFromVersion(version, category, market);
        } catch {
          reason = 'no_price';
        }
      }
    }
    return { contact, reason, variables: variables ?? [], market, price };
  });
  return { rows, selections, version, category, template };
}

export async function estimateCampaign(deps: CampaignDeps, id: string): Promise<Estimate> {
  const ctx = currentContext();
  // 5f-S04: estimating is part of create/edit (PERMISSION_MATRIX); billing managers see costs
  // of launched campaigns in the report instead.
  const { tenant } = assertCan(ctx, 'campaigns.edit');
  const c = await loadCampaign(deps, tenant.organizationId, id);
  const ev = await evaluateCampaign(deps, c);
  const excluded: Partial<Record<ExclusionReason, number>> = {};
  let totalPaise = 0n;
  let eligible = 0;
  for (const r of ev.rows) {
    if (r.reason) excluded[r.reason] = (excluded[r.reason] ?? 0) + 1;
    else {
      eligible++;
      totalPaise += r.price!.pricePaise;
    }
  }
  const dup = ev.selections - ev.rows.length;
  if (dup > 0) excluded.duplicate = dup;
  const wallet = await deps.billing.billing.Wallet.findOne({
    organizationId: tenant.organizationId,
  }).lean();
  const available = wallet ? balancesOf(wallet).available : 0n;
  return {
    total: ev.selections,
    selections: ev.selections,
    eligible,
    excluded,
    totalPaise: totalPaise.toString(),
    pricingVersionId: ev.version?._id.toString() ?? null,
    pricingEffectiveFrom: ev.version?.effectiveFrom.toISOString() ?? null,
    synthetic: ev.version?.synthetic ?? false,
    category: ev.category,
    availablePaise: available.toString(),
    shortfallPaise: (totalPaise > available ? totalPaise - available : 0n).toString(),
  };
}

/** Campaign-level blockers (LLD §8, BR-011, BR-029, WA-009/010, TPL-004/008). Null = sendable. */
export async function campaignBlocker(
  deps: CampaignDeps,
  c: CampaignDoc,
): Promise<{ reason: string; message: string } | null> {
  const org = await deps.core.Organization.findById(c.organizationId, { status: 1 }).lean();
  if (org?.status !== 'active')
    return { reason: 'org_suspended', message: 'The organization is not active' };
  const sub = await findLiveSubscription(deps.billing, c.organizationId);
  if (!sub || !subscriptionView(sub, deps.now()).sendingAllowed) {
    return { reason: 'subscription_inactive', message: 'The subscription does not allow sending' };
  }
  const wallet = await deps.billing.billing.Wallet.findOne({
    organizationId: c.organizationId,
  }).lean();
  if (!wallet || wallet.reservationsBlocked) {
    return { reason: 'subscription_inactive', message: 'Sending is blocked for this organization' };
  }
  if (big(wallet.outstanding) > 0n)
    return { reason: 'outstanding_balance', message: 'An amount is owed' };
  // PLAT-002 / 5i-S07: a switched-off feature stops launches, resumes, scheduled starts and runs.
  if (!(await featureEnabled(deps.conn, 'campaigns', c.organizationId, sub?.planCode))) {
    return {
      reason: 'feature_disabled',
      message: 'Campaign launches are turned off for this organization',
    };
  }
  const { template, number, category } = await campaignRefs(deps, c);
  if (!number || number.status !== 'connected') {
    return {
      reason: 'number_unavailable',
      message: 'The WhatsApp number is disconnected or restricted',
    };
  }
  if (!template || template.status !== 'approved') {
    return { reason: 'template_not_approved', message: 'The template is not approved' };
  }
  const h = template.definition.header;
  if (h && h.type !== 'text') {
    const ok =
      !!h.mediaRef &&
      !!deps.media &&
      !!(await deps.media.sendable(c.organizationId, h.mediaRef, {
        categories: ['library'],
        kinds: [h.type],
      }));
    if (!ok)
      return { reason: 'media_unavailable', message: 'The template header file is not available' };
  }
  if (c.pricedCategory && category !== c.pricedCategory) {
    return {
      reason: 'template_category_changed',
      message: 'WhatsApp changed the template category',
    };
  }
  return null;
}

export async function submitForApproval(deps: CampaignDeps, id: string) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'campaigns.edit');
  const c = await loadCampaign(deps, tenant.organizationId, id);
  if (!(await approvalRequired(deps, tenant.organizationId))) {
    throw new AppError('CONFLICT', 'Approval is not required in this organization');
  }
  campaignSM.assertTransition(c.status, 'pending_approval');
  await transition(deps, c, 'pending_approval', { approval: { state: 'pending' } });
  await audit(deps, ctx!, 'campaign.submitted', c._id);
  return { status: 'pending_approval' as const };
}

/** CAM-004: owner/admin approves or rejects (with comment). */
export async function decideCampaign(deps: CampaignDeps, id: string, input: unknown) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'campaigns.approve');
  const d = parse(
    z.strictObject({ approve: z.boolean(), comment: z.string().trim().max(500).optional() }),
    input,
  );
  const c = await loadCampaign(deps, tenant.organizationId, id);
  if (c.status !== 'pending_approval')
    throw new AppError('INVALID_TRANSITION', 'Nothing to approve');
  // 5f-S05 / PERMISSION_MATRIX note: approver ≠ creator, not enforced for owners.
  if (d.approve && tenant.role !== 'organization_owner' && c.createdBy === actor.userId) {
    throw new AppError('FORBIDDEN', 'Someone else must approve a campaign you created');
  }
  const to = d.approve ? 'approved' : 'draft';
  await transition(deps, c, to, {
    approval: {
      state: d.approve ? 'approved' : 'rejected',
      by: actor.userId,
      at: deps.now(),
      ...(d.comment ? { comment: d.comment } : {}),
    },
  });
  await audit(deps, ctx!, d.approve ? 'campaign.approved' : 'campaign.rejected', c._id);
  return { status: to };
}

async function transition(
  deps: CampaignDeps,
  c: CampaignDoc,
  to: CampaignStatus,
  set: Record<string, unknown> = {},
  unset: Record<string, ''> = {},
) {
  campaignSM.assertTransition(c.status, to);
  const res = await deps.campaigns.Campaign.updateOne(
    { _id: c._id, organizationId: c.organizationId, version: c.version, status: c.status },
    {
      $set: { status: to, ...set },
      ...(Object.keys(unset).length ? { $unset: unset } : {}),
      $inc: { version: 1 },
    },
  );
  if (res.modifiedCount !== 1) throw new AppError('CONFLICT', 'The campaign changed; reload');
}

const launchInput = z.strictObject({
  mode: z.enum(['now', 'schedule']),
  at: z.coerce.date().optional(),
  timezone: z.string().max(64).optional(),
});

/**
 * CAM-005/006/011: launch now (202: the launch job snapshots the audience and reserves funds)
 * or schedule (no funds held until the start time).
 */
export async function launchCampaign(deps: CampaignDeps, id: string, input: unknown) {
  const ctx = currentContext();
  const preTenant = ctx?.tenant;
  const d = parse(launchInput, input);
  const c0 = preTenant ? await loadCampaign(deps, preTenant.organizationId, id) : null;
  const approvalOn = preTenant ? await approvalRequired(deps, preTenant.organizationId) : true;
  assertCan(ctx, 'campaigns.launch', {
    constraints: { approved_or_approval_off: () => !approvalOn || c0?.status === 'approved' },
  });
  const c = c0!;
  // PLAT-002: a feature switched off by the platform blocks launches (after authorization).
  await assertFeature(
    deps.conn,
    'campaigns',
    c.organizationId,
    (await findLiveSubscription(deps.billing, c.organizationId))?.planCode,
  );
  if (approvalOn && c.status !== 'approved') {
    throw new AppError('CONFLICT', 'This campaign needs approval before it can be launched');
  }
  if (!['draft', 'approved', 'scheduled'].includes(c.status) || c.launchAttemptId) {
    throw new AppError('INVALID_TRANSITION', 'This campaign cannot be launched now');
  }
  const blocker = await campaignBlocker(deps, c);
  if (blocker) throw new AppError('CONFLICT', blocker.message, { reason: blocker.reason });
  const est = await estimateCampaign(deps, id);
  if (est.eligible === 0)
    throw new AppError('CONFLICT', 'No contact in this audience can receive the template');
  const now = deps.now();
  if (d.mode === 'schedule') {
    if (!d.at || d.at.getTime() < now.getTime() + MIN_LEAD_MS) {
      throw new AppError('VALIDATION_FAILED', 'Choose a start time at least 5 minutes from now', {
        fields: ['at'],
      });
    }
    await transition(
      deps,
      c,
      'scheduled',
      {
        schedule: {
          at: d.at,
          timezone: d.timezone ?? 'Asia/Kolkata',
          // D-066: the cost the user approves now; a higher cost at start pauses the campaign.
          authorizedTotalPaise: est.totalPaise,
        },
      },
      { lastLaunchError: '' },
    );
    await audit(deps, ctx!, 'campaign.scheduled', c._id, {
      at: d.at.toISOString(),
      authorizedTotalPaise: est.totalPaise,
    });
    return { status: 'scheduled' as const };
  }
  if (BigInt(est.shortfallPaise) > 0n) {
    throw new AppError('INSUFFICIENT_FUNDS', 'Recharge or reduce the audience to send now', {
      shortfallPaise: est.shortfallPaise,
    });
  }
  await requestLaunch(deps, c, ctx!);
  return { status: 'launching' as const };
}

/** Launch lock (BILLING_DESIGN §4.1 step 1) + queued launch job. A second launch gets 409. */
export async function requestLaunch(deps: CampaignDeps, c: CampaignDoc, ctx: RequestContext) {
  const attempt = new Types.ObjectId();
  const now = deps.now();
  await moneyTxn(deps.billing, async (session) => {
    const res = await deps.campaigns.Campaign.updateOne(
      {
        _id: c._id,
        organizationId: c.organizationId,
        // 5f-S01: the campaign must be exactly what was checked (no edit or revert in between).
        version: c.version,
        status: c.status,
        launchAttemptId: trusted({ $exists: false }),
        committedAttemptId: trusted({ $exists: false }),
      },
      {
        $set: { launchAttemptId: attempt, launchStartedAt: now },
        $unset: { lastLaunchError: '' },
        $inc: { version: 1 },
      },
      { session },
    );
    if (res.modifiedCount !== 1) {
      throw new AppError('CONFLICT', 'The campaign changed or is already being launched; reload');
    }
    await enqueue(
      deps.outbox,
      session,
      {
        type: 'campaign.launch',
        organizationId: c.organizationId,
        dedupKey: `campaign-launch:${attempt.toString()}`,
        payload: {
          organizationId: c.organizationId.toString(),
          campaignId: c._id.toString(),
          attemptId: attempt.toString(),
          by:
            ctx.actor.kind === 'user'
              ? ctx.actor.userId
              : `system:${ctx.actor.kind === 'system' ? ctx.actor.job : 'admin'}`,
        },
      },
      now,
    );
    await recordAudit(
      deps.core,
      ctx,
      { action: 'campaign.launch_requested', target: { kind: 'campaign', id: c._id.toString() } },
      session,
      now,
    );
  });
}

/** CAM-008: pause (stops new submissions within one batch, ≤ 10 s). */
export async function pauseCampaign(deps: CampaignDeps, id: string) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'campaigns.edit');
  const c = await loadCampaign(deps, tenant.organizationId, id);
  if (c.status !== 'running' && c.status !== 'scheduled') {
    throw new AppError('INVALID_TRANSITION', 'Only a sending or scheduled campaign can be paused');
  }
  // 5f-B11: the launch job would otherwise override a pause made while it prepares.
  if (c.launchAttemptId && !c.committedAttemptId) {
    throw new AppError('CONFLICT', 'The campaign is being prepared; try again in a moment');
  }
  await transition(deps, c, 'paused', { pauseReason: 'paused_by_user', pausedAt: deps.now() });
  await audit(deps, ctx!, 'campaign.paused', c._id);
  return { status: 'paused' as const };
}

/** CAM-008 / SM-001: resume re-runs the guards; a category change re-prices first (TPL-008). */
export async function resumeCampaign(deps: CampaignDeps, id: string) {
  const ctx = currentContext();
  const preTenant = ctx?.tenant;
  const c0 = preTenant ? await loadCampaign(deps, preTenant.organizationId, id) : null;
  const approvalOn = preTenant ? await approvalRequired(deps, preTenant.organizationId) : true;
  assertCan(ctx, 'campaigns.launch', {
    constraints: {
      approved_or_approval_off: () => !approvalOn || c0?.approval?.state === 'approved',
    },
  });
  const c = c0!;
  if (c.status !== 'paused')
    throw new AppError('INVALID_TRANSITION', 'This campaign is not paused');
  // 5f-B06: one re-pricing at a time.
  if (c.repricing?.state === 'running') {
    throw new AppError('CONFLICT', 'Re-pricing is in progress; try again in a moment');
  }
  const now = deps.now();
  if (!c.committedAttemptId) {
    // Never started: back to scheduled, or launch now when the start time has passed.
    if (c.schedule?.at && c.schedule.at.getTime() > now.getTime()) {
      // D-066: resuming approves the cost at current prices (shown on the campaign page).
      const est = await estimateCampaign(deps, id);
      await transition(
        deps,
        c,
        'scheduled',
        { 'schedule.authorizedTotalPaise': est.totalPaise },
        { pauseReason: '', pausedAt: '' },
      );
      await audit(deps, ctx!, 'campaign.cost_approved', c._id, {
        authorizedTotalPaise: est.totalPaise,
      });
      return { status: 'scheduled' as const };
    }
    if (c.schedule?.at && now.getTime() - c.schedule.at.getTime() > LATENESS_WINDOW_MS) {
      await transition(deps, c, 'failed_missed', {}, { pauseReason: '', pausedAt: '' });
      return { status: 'failed_missed' as const };
    }
    const blocker = await campaignBlocker(deps, c);
    if (blocker) throw new AppError('CONFLICT', blocker.message, { reason: blocker.reason });
    // 6a1-B04b: resuming a paused scheduled start approves the current cost; record it.
    if (c.schedule) {
      const est = await estimateCampaign(deps, id);
      await audit(deps, ctx!, 'campaign.cost_approved', c._id, {
        authorizedTotalPaise: est.totalPaise,
        startsNow: true,
      });
    }
    await requestLaunch(deps, c, ctx!);
    return { status: 'launching' as const };
  }
  const { category } = await campaignRefs(deps, c);
  if (category && c.pricedCategory && category !== c.pricedCategory) {
    const blocker = await campaignBlocker(deps, { ...c, pricedCategory: category });
    if (blocker) throw new AppError('CONFLICT', blocker.message, { reason: blocker.reason });
    await startRepricing(deps, c);
    await audit(deps, ctx!, 'campaign.repricing_started', c._id, {
      from: c.pricedCategory,
      to: category,
    });
    return { status: 'repricing' as const };
  }
  const blocker = await campaignBlocker(deps, c);
  if (blocker) throw new AppError('CONFLICT', blocker.message, { reason: blocker.reason });
  await moneyTxn(deps.billing, async (session) => {
    const res = await deps.campaigns.Campaign.updateOne(
      { _id: c._id, organizationId: c.organizationId, version: c.version, status: 'paused' },
      {
        $set: { status: 'running' },
        $unset: { pauseReason: '', pausedAt: '', pauseNoticeSentAt: '' },
        $inc: { version: 1 },
      },
      { session },
    );
    if (res.modifiedCount !== 1) throw new AppError('CONFLICT', 'The campaign changed; reload');
    await enqueueRun(deps, c, session, `resume:${c.version}`);
  });
  await audit(deps, ctx!, 'campaign.resumed', c._id);
  return { status: 'running' as const };
}

/** Starts TPL-008 re-pricing (the job re-prices pending lines batch by batch). */
export async function startRepricing(deps: CampaignDeps, c: CampaignDoc) {
  await moneyTxn(deps.billing, async (session) => {
    const res = await deps.campaigns.Campaign.updateOne(
      { _id: c._id, organizationId: c.organizationId, version: c.version, status: 'paused' },
      {
        $set: { repricing: { targetGeneration: c.lineGeneration + 1, state: 'running' } },
        $inc: { version: 1 },
      },
      { session },
    );
    if (res.modifiedCount !== 1) throw new AppError('CONFLICT', 'The campaign changed; reload');
    await enqueue(
      deps.outbox,
      session,
      {
        type: 'campaign.reprice',
        organizationId: c.organizationId,
        dedupKey: `campaign-reprice:${c._id.toString()}:${c.lineGeneration + 1}:${c.version}`,
        payload: { organizationId: c.organizationId.toString(), campaignId: c._id.toString() },
      },
      deps.now(),
    );
  });
}

export async function enqueueRun(
  deps: CampaignDeps,
  c: Pick<CampaignDoc, '_id' | 'organizationId'>,
  session: ClientSession | null,
  tag: string,
  availableAt?: Date,
) {
  await enqueue(
    deps.outbox,
    session,
    {
      type: 'campaign.run',
      organizationId: c.organizationId,
      dedupKey: `campaign-run:${c._id.toString()}:${tag}`,
      payload: { organizationId: c.organizationId.toString(), campaignId: c._id.toString() },
      ...(availableAt ? { availableAt } : {}),
    },
    deps.now(),
  );
}

/** Queues the cancel finisher (releases unsent lines); `tag` makes repeated runs possible. */
export async function enqueueFinish(
  deps: CampaignDeps,
  c: Pick<CampaignDoc, '_id' | 'organizationId'>,
  tag: string,
  availableAt?: Date,
  session: ClientSession | null = null,
) {
  await enqueue(
    deps.outbox,
    session,
    {
      type: 'campaign.finish',
      organizationId: c.organizationId,
      dedupKey: `campaign-finish:${c._id.toString()}:${tag}`,
      payload: { organizationId: c.organizationId.toString(), campaignId: c._id.toString() },
      ...(availableAt ? { availableAt } : {}),
    },
    deps.now(),
  );
}

/** CAM-008: cancel. Unsent lines are released by the cancel job; sent messages cannot be recalled (BR-021). */
export async function cancelCampaign(deps: CampaignDeps, id: string) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'campaigns.edit');
  const c = await loadCampaign(deps, tenant.organizationId, id);
  if (c.launchAttemptId && !c.committedAttemptId) {
    throw new AppError('CONFLICT', 'The campaign is being prepared; try again in a moment');
  }
  campaignSM.assertTransition(c.status, 'cancelled');
  await moneyTxn(deps.billing, async (session) => {
    const res = await deps.campaigns.Campaign.updateOne(
      { _id: c._id, organizationId: c.organizationId, version: c.version, status: c.status },
      { $set: { status: 'cancelled', completedAt: deps.now() }, $inc: { version: 1 } },
      { session },
    );
    if (res.modifiedCount !== 1) throw new AppError('CONFLICT', 'The campaign changed; reload');
    if (c.committedAttemptId) {
      await enqueue(
        deps.outbox,
        session,
        {
          type: 'campaign.finish',
          organizationId: c.organizationId,
          dedupKey: `campaign-finish:${c._id.toString()}:cancel`,
          payload: { organizationId: c.organizationId.toString(), campaignId: c._id.toString() },
        },
        deps.now(),
      );
    }
    await recordAudit(
      deps.core,
      ctx!,
      { action: 'campaign.cancelled', target: { kind: 'campaign', id: c._id.toString() } },
      session,
      deps.now(),
    );
  });
  return { status: 'cancelled' as const };
}

const listInput = z.strictObject({ status: z.enum(CAMPAIGN_STATUSES).optional() });

export async function listCampaigns(deps: CampaignDeps, input: unknown = {}) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'campaigns.view');
  const f = parse(listInput, input);
  const rows = await deps.campaigns.Campaign.find({
    organizationId: tenant.organizationId,
    ...(f.status ? { status: f.status } : {}),
  })
    .sort({ updatedAt: -1 })
    .limit(200)
    .lean();
  return rows.map((c) => ({
    id: c._id.toString(),
    name: c.name,
    status: c.status,
    preparing: !!c.launchAttemptId && !c.committedAttemptId,
    scheduledAt: c.schedule?.at?.toISOString() ?? null,
    startedAt: c.startedAt?.toISOString() ?? null,
    updatedAt: c.updatedAt.toISOString(),
  }));
}

export { loadCampaign };

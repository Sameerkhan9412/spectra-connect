import { decide } from '../authz/matrix';
import { assertCan } from '../authz/policy';
import { currentContext } from '../context';
import { variableCount } from './audience';
import type { CampaignDeps } from './deps';
import { campaignReport } from './engine';
import { campaignRefs, loadCampaign } from './service';

/** Campaign detail for the wizard and the live view (UX 5.7, CAM-010). */
export async function getCampaign(deps: CampaignDeps, id: string) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'campaigns.view');
  const c = await loadCampaign(deps, tenant.organizationId, id);
  const { template, number, category } = await campaignRefs(deps, c);
  const org = await deps.core.Organization.findById(tenant.organizationId, { settings: 1 }).lean();
  const can = (a: Parameters<typeof decide>[1]) => decide(tenant.role, a).kind !== 'deny';
  // 5f-S04: roles without edit (billing managers: cost view) do not get content or audience.
  const full = can('campaigns.edit');
  return {
    id: c._id.toString(),
    name: c.name,
    status: c.status,
    preparing: !!c.launchAttemptId && !c.committedAttemptId,
    numberId: c.numberId?.toString() ?? null,
    numberLabel: number?.displayPhone ?? null,
    templateId: c.templateId?.toString() ?? null,
    templateName: template?.name ?? null,
    templateBody: full ? (template?.definition.body ?? null) : null,
    templateCategory: category,
    variableCount: template ? variableCount(template.definition.body) : 0,
    audience: full ? c.audience : { groupIds: [], tags: [], segmentIds: [], contactIds: [] },
    variableMapping: full ? c.variableMapping : [],
    schedule: c.schedule?.at
      ? { at: c.schedule.at.toISOString(), timezone: c.schedule.timezone }
      : null,
    approval: c.approval?.state
      ? {
          state: c.approval.state,
          comment: c.approval.comment ?? null,
          at: c.approval.at?.toISOString() ?? null,
        }
      : null,
    approvalRequired: org?.settings.campaignApprovalRequired ?? false,
    pauseReason: c.pauseReason ?? null,
    pausedAt: c.pausedAt?.toISOString() ?? null,
    repricing: c.repricing?.state ? { state: c.repricing.state } : null,
    lastLaunchError: c.lastLaunchError?.code
      ? {
          code: c.lastLaunchError.code,
          message: c.lastLaunchError.message,
          shortfallPaise: c.lastLaunchError.shortfallPaise ?? null,
        }
      : null,
    startedAt: c.startedAt?.toISOString() ?? null,
    completedAt: c.completedAt?.toISOString() ?? null,
    report: await campaignReport(deps, c),
    can: {
      edit: can('campaigns.edit'),
      approve: can('campaigns.approve'),
      launch: can('campaigns.launch'),
    },
  };
}
export type CampaignView = Awaited<ReturnType<typeof getCampaign>>;

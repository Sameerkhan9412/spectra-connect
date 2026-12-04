import { ingestMetaWebhook } from '../whatsapp/webhooks';
import type { WhatsAppDeps } from '../whatsapp/service';
import type { BillingDeps } from '../billing/wallet';
import type { CampaignDeps } from './deps';
import { applyMessageStatusInTxn, pauseCampaignsForTemplateInTxn } from './engine';
import { registerCampaignModels } from './models';
import { registerRateLimitModels } from '../ratelimit/shared';
import { signMetaBody } from '@spectra/whatsapp';

/**
 * Builds campaign dependencies and wires the WhatsApp webhook hooks (status → messages and
 * billing; template category change → pause campaigns). Used by the web app and the worker.
 */
export function createCampaignDeps(wa: WhatsAppDeps, billing: BillingDeps): CampaignDeps {
  const deps: CampaignDeps = {
    conn: wa.conn,
    core: wa.core,
    contacts: wa.contacts,
    wa: wa.wa,
    billing,
    campaigns: registerCampaignModels(wa.conn),
    outbox: wa.outbox,
    provider: wa.provider,
    providerName: wa.providerName,
    now: wa.now,
    limits: registerRateLimitModels(wa.conn),
    ...(billing.log ? { log: billing.log } : {}),
  };
  wa.hooks = {
    messageStatus: (session, ctx, mapping, change) =>
      applyMessageStatusInTxn(deps, session, ctx, mapping, change),
    templateCategoryChanged: (session, org, templateId) =>
      pauseCampaignsForTemplateInTxn(deps, session, org, templateId),
  };
  return deps;
}

/** Mock provider only: deliver a queued Meta-format webhook through the real signed ingress. */
export async function deliverMockMetaWebhook(wa: WhatsAppDeps, payload: Record<string, unknown>) {
  if (wa.providerName !== 'mock' || typeof payload.body !== 'string') {
    return { status: 'rejected' as const, reason: 'not mock' };
  }
  const body = Buffer.from(payload.body);
  return ingestMetaWebhook(wa, body, signMetaBody(body, wa.metaAppSecret));
}

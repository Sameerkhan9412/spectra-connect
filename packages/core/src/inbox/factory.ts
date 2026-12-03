import type { CampaignDeps } from '../campaigns/deps';
import type { WhatsAppDeps } from '../whatsapp/service';
import { registerInboxModels } from './models';
import { applyInboundMessageInTxn, publishInTxn, type InboxDeps } from './service';

/**
 * Builds inbox dependencies and wires the webhook hook for inbound messages and the realtime
 * publisher used by status processing (web app and worker).
 */
export function createInboxDeps(wa: WhatsAppDeps, c: CampaignDeps): InboxDeps {
  const deps: InboxDeps = { c, inbox: registerInboxModels(wa.conn), wa };
  wa.hooks = {
    ...wa.hooks,
    inboundMessage: (session, ctx, mapping, change) =>
      applyInboundMessageInTxn(deps, session, ctx, mapping, change),
  };
  c.realtime = (session, org, event) => publishInTxn(deps, session, org, event);
  return deps;
}

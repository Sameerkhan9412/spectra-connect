import { Types } from 'mongoose';
import type { CampaignDeps } from '../campaigns/deps';
import type { WhatsAppDeps } from '../whatsapp/service';
import { registerInboxModels } from './models';
import { applyInboundMessageInTxn, publishInTxn, type InboxDeps } from './service';

/**
 * Builds inbox dependencies and wires the webhook hook for inbound messages and the realtime
 * publisher used by status processing (web app and worker).
 */
export function createInboxDeps(
  wa: WhatsAppDeps,
  c: CampaignDeps,
  opts: { allowSimulation?: boolean } = {},
): InboxDeps {
  const deps: InboxDeps = {
    c,
    inbox: registerInboxModels(wa.conn),
    wa,
    ...(opts.allowSimulation ? { allowSimulation: true } : {}),
  };
  wa.hooks = {
    ...wa.hooks,
    inboundMessage: (session, ctx, mapping, change) =>
      applyInboundMessageInTxn(deps, session, ctx, mapping, change),
  };
  c.realtime = (session, org, event) => publishInTxn(deps, session, org, event);
  c.billing.onLineSettled = async (session, org, messageId, charged) => {
    if (!Types.ObjectId.isValid(messageId)) return;
    await c.campaigns.Message.updateOne(
      { _id: new Types.ObjectId(messageId), organizationId: org },
      { $set: { 'billing.chargedPaise': charged } },
      { session },
    );
  };
  c.billing.markAttemptedUnknown = async (session, org, messageId) => {
    if (!Types.ObjectId.isValid(messageId)) return false;
    const id = new Types.ObjectId(messageId);
    const m = await c.campaigns.Message.findOne({ _id: id, organizationId: org }, null, {
      session,
    }).lean();
    if (!m || (m.billing?.settlementState ?? 'none') !== 'none') return false;
    if (m.status === 'unknown') return true;
    if (m.status !== 'queued' || !m.dispatch?.attemptAt) return false;
    const u = await c.campaigns.Message.updateOne(
      { _id: id, organizationId: org, status: 'queued' },
      {
        $set: { status: 'unknown' },
        $push: { statusHistory: { status: 'unknown', at: c.now() } },
        $inc: { version: 1 },
      },
      { session },
    );
    return u.modifiedCount === 1;
  };
  c.billing.onLineExpired = async (session, org, messageId, wasUnknown) => {
    if (!Types.ObjectId.isValid(messageId)) return;
    const id = new Types.ObjectId(messageId);
    await c.campaigns.Message.updateOne(
      { _id: id, organizationId: org, 'billing.settlementState': 'none' },
      {
        $set: {
          'billing.settlementState': 'released',
          ...(wasUnknown ? { status: 'failed_unreconciled' } : {}),
        },
        ...(wasUnknown
          ? { $push: { statusHistory: { status: 'failed_unreconciled', at: c.now() } } }
          : {}),
        $inc: { version: 1 },
      },
      { session },
    );
    await publishInTxn(deps, session, org, { kind: 'message.status', messageId: id });
  };
  return deps;
}

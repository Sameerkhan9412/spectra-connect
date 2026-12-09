import { expireMoneyDecisions } from '../admin/money-decisions';
import { monitorRefunds, type NotifyEscalation } from '../billing/refund-monitor';
import { notifyLongHeldFunds } from '../reports/held-funds';
import { trusted } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import { Types } from 'mongoose';
import { deliverMockPaymentEvent } from '../billing/mock';
import { dispatchPriceChangeNotices } from '../billing/price-notice';
import { processPaymentWebhook, sweepPaymentOrders } from '../billing/payments';
import { reconcileAll } from '../billing/reconcile';
import { submitRefund, sweepSubmittedRefunds } from '../billing/refunds';
import { expireReservationLines } from '../billing/reservations';
import { runSubscriptionRenewals } from '../billing/subscriptions';
import type { BillingDeps } from '../billing/wallet';
import type { CampaignDeps } from '../campaigns/deps';
import {
  finishCancelled,
  maybeFinanciallyClose,
  runBatch,
  runCampaignMaintenance,
  runLaunch,
  runRepricing,
  settlePending,
} from '../campaigns/engine';
import { deliverMockMetaWebhook } from '../campaigns/factory';
import { runSingleSend, type InboxDeps } from '../inbox/service';
import {
  deleteStoredObject,
  eraseContactMedia,
  ingestInboundMedia,
  runMediaMaintenance,
  runScan,
  type MediaDeps,
} from '../media/service';
import { purgeExportFile, runExportJob } from '../contacts/queued';
import { commitImport } from '../contacts/service';
import { runWithContext, systemTenantContext, type RequestContext } from '../context';
import { resolveTenant, type TenancyDeps } from '../tenancy/service';
import type { WhatsAppDeps } from '../whatsapp/service';
import { deliverMockTemplateReview, processWebhookEvent } from '../whatsapp/webhooks';
import {
  dispatchNotice,
  noticeFromBillingEvent,
  sendAccountEmail,
  sendNotificationEmail,
  sendSealedEmail,
  type NotifyDeps,
  queueAccountEmail,
} from '../notifications/service';
import { applyMfaRecovery, expireMfaRecoveries } from '../admin/mfa-recovery';
import { expireAdjustments, type AdminDeps } from '../admin/service';
import { PermanentJobError, type JobHandler } from './outbox';

export interface JobDeps {
  wa: WhatsAppDeps;
  tenancy: TenancyDeps;
  /** Optional so test harnesses without billing can build handlers; the worker always passes it. */
  billing?: BillingDeps;
  /** Campaign engine (5f); optional for test harnesses that do not run campaigns. */
  campaigns?: CampaignDeps;
  /** Inbox (5g); optional for test harnesses without an inbox. */
  inbox?: InboxDeps;
  /** Media (5h); optional for test harnesses without media. */
  media?: MediaDeps;
  /** Notifications (NOTIF-001/002): in-app rows and email; optional for test harnesses. */
  notify?: NotifyDeps;
  /** Platform admin jobs (P6-6 expiry, AUTH-012 recovery); optional for test harnesses. */
  admin?: AdminDeps;
}

const str = (p: Record<string, unknown>, k: string): string => {
  const v = p[k];
  if (typeof v !== 'string' || v.length === 0) throw new PermanentJobError(`bad payload: ${k}`);
  return v;
};
const orgOf = (p: Record<string, unknown>) => {
  const id = str(p, 'organizationId');
  if (!Types.ObjectId.isValid(id)) throw new PermanentJobError('bad payload: organizationId');
  return new Types.ObjectId(id);
};

/**
 * R52: emails the billing contacts when a refund escalates (every active administrator when none
 * is marked, and always at high priority). Queued with the escalation.
 */
function refundEscalationEmails(admin: AdminDeps): NotifyEscalation {
  return async (session, e) => {
    const active = await admin.admin.PlatformAdmin.find(
      { status: 'active' },
      { userId: 1, billingContact: 1 },
      { session },
    ).lean();
    const contacts = active.filter((a) => a.billingContact);
    const to = e.priority === 'high' || contacts.length === 0 ? active : contacts;
    for (const a of to) {
      await queueAccountEmail(
        admin.outbox,
        session,
        {
          userId: a.userId,
          kind: 'admin_refund_escalated',
          data: { refundId: e.refundId, priority: e.priority, hours: String(e.hours) },
          dedupKey: `refund-escalated:${e.refundId}:${e.priority}:${a.userId}`,
        },
        admin.now(),
      );
    }
  };
}

/**
 * Queued user work runs as the requester, with their *current* membership and role
 * (re-resolved now, not copied from the request). Returns null when they lost access.
 * Accepted snapshot (5d review 5d-15): `mfaVerified` and email verification are taken from the
 * request that queued the job (the server wrote the payload); they only matter for roles and
 * org policies that need MFA, and role and membership are always re-checked here.
 */
async function requesterContext(
  deps: JobDeps,
  p: Record<string, unknown>,
  correlationId: string,
): Promise<RequestContext | null> {
  const userId = str(p, 'userId');
  const resolved = await resolveTenant(deps.tenancy, userId, orgOf(p).toString(), correlationId);
  if (!resolved || resolved.organizationStatus !== 'active') return null;
  return {
    actor: {
      kind: 'user',
      userId,
      sessionId: `job:${correlationId}`,
      emailVerified: true,
      mfaVerified: p.mfaVerified === true,
    },
    tenant: resolved.tenant,
    correlationId,
  };
}

export function createJobHandlers(deps: JobDeps): Readonly<Record<string, JobHandler>> {
  const contacts = deps.wa.contacts;
  const billing = (): BillingDeps => {
    if (!deps.billing) throw new PermanentJobError('billing is not configured in this process');
    return deps.billing;
  };
  const campaigns = (): CampaignDeps => {
    if (!deps.campaigns)
      throw new PermanentJobError('campaigns are not configured in this process');
    return deps.campaigns;
  };
  const corr = (ev: { _id: Types.ObjectId }) => `outbox:${ev._id.toString()}`;
  const media = (): MediaDeps => {
    if (!deps.media) throw new PermanentJobError('media is not configured in this process');
    return deps.media;
  };
  return Object.freeze({
    // ------------------------------------------------------------------ media (5h)
    'media.scan': (p, ev) => runScan(media(), orgOf(p), str(p, 'assetId'), corr(ev)),
    'media.ingest': (p, ev) => ingestInboundMedia(media(), orgOf(p), str(p, 'messageId'), corr(ev)),
    'media.delete': async (p, ev) => {
      const org = orgOf(p);
      await runWithContext(systemTenantContext('media-delete', org, corr(ev)), () =>
        deleteStoredObject(media(), org, str(p, 'assetId')),
      );
    },
    'media.maintenance': async () => {
      await runMediaMaintenance(media());
    },

    // ------------------------------------------------------------------ inbox (5g)
    'inbox.send': async (p, ev) => {
      if (!deps.inbox) throw new PermanentJobError('inbox is not configured in this process');
      await runSingleSend(deps.inbox, orgOf(p), str(p, 'messageId'), corr(ev), ev.attempts);
    },

    // ------------------------------------------------------------------ campaigns (5f)
    'campaign.launch': (p, ev) =>
      runLaunch(
        campaigns(),
        {
          organizationId: orgOf(p),
          campaignId: str(p, 'campaignId'),
          attemptId: str(p, 'attemptId'),
          by: str(p, 'by'),
        },
        corr(ev),
      ),
    'campaign.run': (p, ev) =>
      runBatch(
        campaigns(),
        { organizationId: orgOf(p), campaignId: str(p, 'campaignId') },
        corr(ev),
      ),
    'campaign.finish': (p, ev) =>
      finishCancelled(
        campaigns(),
        { organizationId: orgOf(p), campaignId: str(p, 'campaignId') },
        corr(ev),
      ),
    'campaign.reprice': (p, ev) =>
      runRepricing(
        campaigns(),
        { organizationId: orgOf(p), campaignId: str(p, 'campaignId') },
        corr(ev),
      ),
    'campaign.check_close': async (p, ev) => {
      const org = orgOf(p);
      const id = str(p, 'campaignId');
      if (!Types.ObjectId.isValid(id)) throw new PermanentJobError('bad payload: campaignId');
      await runWithContext(systemTenantContext('campaign-runner', org, corr(ev)), () =>
        maybeFinanciallyClose(campaigns(), org, new Types.ObjectId(id)),
      );
    },
    'billing.settle': async (p, ev) => {
      await settlePending(campaigns(), orgOf(p), corr(ev));
    },
    'campaigns.maintenance': async () => {
      await runCampaignMaintenance(campaigns());
    },
    'mock.meta_webhook': async (p) => {
      const r = await deliverMockMetaWebhook(deps.wa, p);
      if (r.status === 'rejected')
        throw new PermanentJobError(`mock delivery rejected: ${r.reason}`);
    },

    // ------------------------------------------------------------------ billing (5e)
    'payments.webhook_process': (p) =>
      processPaymentWebhook(billing(), str(p, 'eventId'), str(p, 'providerEventId')),

    'mock.payment_webhook': async (p) => {
      const r = await deliverMockPaymentEvent(billing(), p);
      if (r.status === 'rejected')
        throw new PermanentJobError(`mock delivery rejected: ${r.reason}`);
    },

    'payments.refund_submit': (p, ev) =>
      submitRefund(
        billing(),
        orgOf(p),
        str(p, 'refundId'),
        `outbox:${ev._id.toString()}`,
        ev.attempts,
      ),

    'payments.sweep': async () => {
      await sweepPaymentOrders(billing());
      await sweepSubmittedRefunds(billing()); // 6d: no-tunnel refund completion
      // R52: adopt refunds that reached the provider, and escalate old unresolved ones.
      const admin = deps.admin;
      await monitorRefunds(billing(), admin ? refundEscalationEmails(admin) : undefined);
    },

    'subscriptions.renewals': async () => {
      await runSubscriptionRenewals(billing());
    },

    'billing.expire_lines': async () => {
      await expireReservationLines(billing());
      // D-078: tell customers about funds held longer than the normal processing period.
      if (deps.campaigns) await notifyLongHeldFunds(deps.campaigns);
    },

    'billing.reconcile': async () => {
      const r = await reconcileAll(billing());
      billing().log?.info(r, 'billing reconciliation finished');
    },

    /**
     * Notifications (NOTIF-001/002, FS-46): billing and campaign events and admin owner notices
     * become in-app rows for the roles that can act on them, then one email job per row. Without
     * notification deps (test harnesses) billing events are only logged, without personal data.
     */
    'billing.notify': async (p, ev) => {
      if (!deps.notify) {
        billing().log?.info(
          { kind: p.kind, organizationId: p.organizationId },
          'billing notification',
        );
        return;
      }
      const n = noticeFromBillingEvent(p);
      await dispatchNotice(deps.notify, {
        organizationId: orgOf(p),
        kind: n.kind,
        data: n.data,
        eventKey: ev._id.toString(),
        correlationId: `outbox:${ev._id.toString()}`,
      });
    },

    'notify.dispatch': async (p, ev) => {
      if (!deps.notify) throw new Error('notifications are not configured');
      await dispatchNotice(deps.notify, {
        organizationId: orgOf(p),
        kind: str(p, 'kind'),
        data: p.data,
        eventKey: ev._id.toString(),
        correlationId: `outbox:${ev._id.toString()}`,
      });
    },

    // 5i-S02: owner notices (suspension, support access), queued with the change.
    // D-066: price change notices for the organizations a verified version affects.
    'pricing.notice': async (p, ev) => {
      await dispatchPriceChangeNotices(
        billing(),
        str(p, 'pricingVersionId'),
        `outbox:${ev._id.toString()}`,
      );
    },

    'owner.notify': async (p, ev) => {
      if (!deps.notify) throw new Error('owner notification is not configured');
      await dispatchNotice(deps.notify, {
        organizationId: orgOf(p),
        kind: 'owner_notice',
        data: { subject: str(p, 'subject'), text: str(p, 'text') },
        eventKey: ev._id.toString(),
        correlationId: `outbox:${ev._id.toString()}`,
      });
    },

    'email.notification': async (p, ev) => {
      if (!deps.notify) throw new Error('notifications are not configured');
      await sendNotificationEmail(
        deps.notify,
        orgOf(p),
        str(p, 'notificationId'),
        `outbox:${ev._id.toString()}`,
      );
    },

    'email.account': async (p, ev) => {
      if (!deps.notify) throw new Error('notifications are not configured');
      await sendAccountEmail(deps.notify, p, ev._id.toString());
    },

    'email.sealed': async (p) => {
      if (!deps.notify) throw new Error('notifications are not configured');
      await sendSealedEmail(deps.notify, p);
    },

    // P6-6 / AUTH-012: undecided adjustments and recovery requests expire (idempotent).
    'admin.expire_requests': async () => {
      if (!deps.admin) throw new Error('admin jobs are not configured');
      await expireAdjustments(deps.admin);
      await expireMoneyDecisions(deps.admin);
      await expireMfaRecoveries(deps.admin);
    },

    'admin.mfa_recovery_apply': async (p) => {
      if (!deps.admin) throw new Error('admin jobs are not configured');
      await applyMfaRecovery(deps.admin, str(p, 'recoveryId'));
    },

    'webhook.process': (p) => processWebhookEvent(deps.wa, str(p, 'eventId')),

    'mock.template_review': async (p) => {
      const r = await deliverMockTemplateReview(deps.wa, p);
      if (r.status === 'rejected')
        throw new PermanentJobError(`mock delivery rejected: ${r.reason}`);
    },

    'contacts.import_commit': async (p, ev) => {
      const org = orgOf(p);
      const jobId = str(p, 'jobId');
      if (!Types.ObjectId.isValid(jobId)) throw new PermanentJobError('bad payload: jobId');
      const correlationId = `outbox:${ev._id.toString()}`;
      const sys = systemTenantContext('queued-work', org, correlationId);
      const fail = (reason: string) =>
        runWithContext(sys, () =>
          contacts.contacts.ImportJob.updateOne(
            {
              _id: new Types.ObjectId(jobId),
              organizationId: org,
              status: trusted({ $in: ['queued', 'running'] }) as unknown as 'queued',
            },
            { $set: { status: 'failed', failureReason: reason }, $unset: { rows: '' } },
          ),
        );
      const job = await runWithContext(sys, () =>
        contacts.contacts.ImportJob.findOne(
          { _id: new Types.ObjectId(jobId), organizationId: org },
          { status: 1, duplicatePolicy: 1 },
        ).lean(),
      );
      if (!job || (job.status !== 'queued' && job.status !== 'running')) return; // already finished
      if (job.status === 'running') {
        // A previous attempt stopped mid-way. Batches are transactional and existing contacts
        // are skipped, so uploading the file again finishes the import safely.
        await fail(
          'The import was interrupted. Upload the file again to finish it; contacts already added are skipped.',
        );
        return;
      }
      const ctx = await requesterContext(deps, p, correlationId);
      if (!ctx) {
        await fail('The person who started this import no longer has access.');
        return;
      }
      try {
        await runWithContext(ctx, () =>
          commitImport(contacts, { jobId, duplicatePolicy: job.duplicatePolicy ?? 'skip' }),
        );
      } catch (err) {
        // commitImport records failures it can explain (quota, permissions) on the job itself.
        if (err instanceof AppError) {
          await fail(err.message.slice(0, 300));
          return;
        }
        throw err;
      }
    },

    'contacts.export_purge': async (p, ev) => {
      const org = orgOf(p);
      await runWithContext(
        systemTenantContext('queued-work', org, `outbox:${ev._id.toString()}`),
        () => purgeExportFile(contacts, org, str(p, 'exportId')),
      );
    },

    /**
     * PRIV-006 / DATA_MODEL §7: after an erasure, redact stored webhook payloads that mention the
     * person and drop prepared export files of the organization (they may contain the person).
     */
    'erasure.propagate': async (p, ev) => {
      const org = orgOf(p);
      const hashes = [p.phoneHash, p.bsuidHash].filter(
        (h): h is string => typeof h === 'string' && h.length > 0,
      );
      const now = deps.wa.now();
      await deps.wa.wa.WebhookEvent.updateMany(
        { contactRefs: trusted({ $in: hashes }) },
        {
          $set: {
            payloadEnc: deps.wa.box.encrypt('{"object":"whatsapp_business_account","entry":[]}'),
            redactedAt: now,
          },
          $unset: { contactRefs: '' },
        },
      );
      await runWithContext(
        systemTenantContext('queued-work', org, `outbox:${ev._id.toString()}`),
        () =>
          contacts.contacts.ExportJob.updateMany(
            { organizationId: org, file: trusted({ $exists: true }) },
            { $set: { status: 'expired' }, $unset: { file: '' } },
          ),
      );
      // 5f-S02: campaign snapshots and outbound messages keep no phone number or variables of an
      // erased person (PRIV-006). Message status and billing records stay (no personal data).
      const contactId =
        typeof p.contactId === 'string' && Types.ObjectId.isValid(p.contactId)
          ? new Types.ObjectId(p.contactId)
          : null;
      if (contactId && deps.campaigns) {
        const cdeps = deps.campaigns;
        await runWithContext(
          systemTenantContext('queued-work', org, `outbox:${ev._id.toString()}`),
          async () => {
            await cdeps.campaigns.CampaignRecipient.updateMany(
              { organizationId: org, contactId },
              { $set: { 'recipient.phoneE164': 'erased', variables: [] }, $inc: { version: 1 } },
            );
            // 5g-S01: inbox texts, captions, media refs and the WhatsApp user ID go as well.
            await cdeps.campaigns.Message.updateMany(
              { organizationId: org, contactId },
              {
                $set: { 'recipient.phoneE164': 'erased', params: [] },
                $unset: { body: '', mediaId: '', 'media.filename': '', 'recipient.bsuid': '' },
                $inc: { version: 1 },
              },
            );
            if (deps.inbox) {
              const convs = await deps.inbox.inbox.Conversation.find(
                { organizationId: org, contactId },
                { _id: 1 },
              ).lean();
              const ids = convs.map((c) => c._id);
              await deps.inbox.inbox.Conversation.updateMany(
                { organizationId: org, contactId },
                { $unset: { lastPreview: '' }, $inc: { version: 1 } },
              );
              await deps.inbox.inbox.InboxNote.deleteMany({
                organizationId: org,
                conversationId: trusted({ $in: ids }) as unknown as Types.ObjectId,
              });
            }
            // 5h: the person's conversation files (inbound and sent attachments).
            if (deps.media) await eraseContactMedia(deps.media, org, contactId);
          },
        );
      }
    },

    'contacts.export': async (p, ev) => {
      const org = orgOf(p);
      const exportId = str(p, 'exportId');
      if (!Types.ObjectId.isValid(exportId)) throw new PermanentJobError('bad payload: exportId');
      const correlationId = `outbox:${ev._id.toString()}`;
      const ctx = await requesterContext(deps, p, correlationId);
      if (!ctx) {
        await runWithContext(systemTenantContext('queued-work', org, correlationId), () =>
          contacts.contacts.ExportJob.updateOne(
            { _id: new Types.ObjectId(exportId), organizationId: org, status: 'queued' },
            {
              $set: {
                status: 'failed',
                failureReason: 'The person who requested this export no longer has access.',
              },
            },
          ),
        );
        return;
      }
      await runWithContext(ctx, () => runExportJob(contacts, exportId));
    },
  });
}

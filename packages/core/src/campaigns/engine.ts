import { randomUUID } from 'node:crypto';
import { isDuplicateKeyError, trusted } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import { metaStatusPayload, mockStatusSequence, type SendResult } from '@spectra/whatsapp';
import { Types, type ClientSession } from 'mongoose';
import { recordAudit } from '../audit';
import { openCase } from '../billing/cases';
import { priceFromVersion, resolvePricingVersion } from '../billing/pricing';
import { findLiveSubscription } from '../billing/subscriptions';
import {
  big,
  isLedgerReplay,
  loadWallet,
  moneyTxn,
  postItemsInTxn,
  type PostItem,
} from '../billing/wallet';
import { runWithContext, systemTenantContext, type RequestContext } from '../context';
import { enqueue, PermanentJobError } from '../jobs/outbox';
import { exclusionFor, suppressedHashes } from './audience';
import type { CampaignDeps } from './deps';
import { closeLinesInTxn, markPendingReconciliationInTxn, type LineClose } from './lines';
import type { CampaignDoc, CampaignRecipientDoc, ExclusionReason } from './models';
import {
  campaignBlocker,
  campaignRefs,
  campaignSM,
  enqueueRun,
  evaluateCampaign,
  LATENESS_WINDOW_MS,
  requestLaunch,
} from './service';

/**
 * Campaign execution (CAM-005/006/007/008/014/017, LLD §8, BILLING_DESIGN §4–§5). All work runs in
 * outbox jobs (MongoDB is the source of truth); each job is idempotent and can run twice.
 */

const DELIVERY_WAIT_MS = 30 * 24 * 3600 * 1000; // BILL-016 [PROVISIONAL]
const RECONCILIATION_WINDOW_MS = 72 * 3600 * 1000; // D-027 [PROVISIONAL]
const LEASE_MS = 2 * 60_000;
const RETRY_BACKOFF_MS = 30_000;
const FAILURE_PAUSE = { minAttempts: 200, ratio: 0.2 }; // CAM-016 [PROVISIONAL]
const PAUSE_LIMIT_MS = 14 * 24 * 3600 * 1000; // CAM-017 [PROVISIONAL]
const PAUSE_NOTICE_MS = 48 * 3600 * 1000;
const SETTLEMENT_BATCH = 150; // BILLING_DESIGN §5.1
const MATERIALIZE_BATCH = 500;

const sys = (job: string, org: Types.ObjectId, correlationId: string) =>
  systemTenantContext(job, org, correlationId);

async function loadCampaignSys(deps: CampaignDeps, org: Types.ObjectId, id: string) {
  if (!Types.ObjectId.isValid(id)) throw new PermanentJobError('bad campaign id');
  return deps.campaigns.Campaign.findOne({
    _id: new Types.ObjectId(id),
    organizationId: org,
  }).lean();
}

async function pauseWith(deps: CampaignDeps, c: CampaignDoc, reason: string, ctx: RequestContext) {
  await moneyTxn(deps.billing, async (session) => {
    const res = await deps.campaigns.Campaign.updateOne(
      {
        _id: c._id,
        organizationId: c.organizationId,
        status: trusted({ $in: ['running', 'scheduled'] }) as unknown as 'running',
      },
      {
        $set: { status: 'paused', pauseReason: reason, pausedAt: deps.now() },
        $inc: { version: 1 },
      },
      { session },
    );
    if (res.modifiedCount !== 1) return;
    await recordAudit(
      deps.core,
      ctx,
      {
        action: 'campaign.auto_paused',
        target: { kind: 'campaign', id: c._id.toString() },
        diff: { reason },
      },
      session,
      deps.now(),
    );
    await enqueue(
      deps.outbox,
      session,
      {
        type: 'billing.notify',
        organizationId: c.organizationId,
        dedupKey: `campaign-paused:${c._id.toString()}:${c.version}`,
        payload: { organizationId: c.organizationId.toString(), kind: 'campaign_paused', reason },
      },
      deps.now(),
    );
  });
}

// ---------------------------------------------------------------- launch (T2)

/**
 * Launch job: snapshot the audience for this attempt (outside the transaction, in batches), then
 * activate in one transaction: reserve the full total, create the campaign reservation, mark the
 * campaign running (BILLING_DESIGN §4.1). Any failure clears the lock; no partial launch.
 */
export async function runLaunch(
  deps: CampaignDeps,
  p: { organizationId: Types.ObjectId; campaignId: string; attemptId: string; by: string },
  correlationId: string,
) {
  const ctx = sys('campaign-launch', p.organizationId, correlationId);
  return runWithContext(ctx, async () => {
    const c = await loadCampaignSys(deps, p.organizationId, p.campaignId);
    if (!c || c.launchAttemptId?.toString() !== p.attemptId || c.committedAttemptId) return; // stale
    const attempt = c.launchAttemptId;
    const fail = async (code: string, message: string, shortfall?: bigint) => {
      await deps.campaigns.CampaignRecipient.deleteMany({
        organizationId: c.organizationId,
        campaignId: c._id,
        launchAttemptId: attempt,
      });
      const scheduledStart =
        c.status === 'scheduled' || (c.status === 'paused' && !!c.schedule?.at);
      const to = scheduledStart
        ? code === 'INSUFFICIENT_FUNDS'
          ? 'failed_insufficient_funds'
          : 'paused'
        : c.status;
      await deps.campaigns.Campaign.updateOne(
        { _id: c._id, organizationId: c.organizationId, launchAttemptId: attempt },
        {
          $set: {
            status: to,
            lastLaunchError: {
              code,
              message: message.slice(0, 300),
              at: deps.now(),
              ...(shortfall ? { shortfallPaise: shortfall.toString() } : {}),
            },
            ...(to === 'paused' ? { pauseReason: code.toLowerCase(), pausedAt: deps.now() } : {}),
          },
          $unset: { launchAttemptId: '', launchStartedAt: '' },
          $inc: { version: 1 },
        },
      );
      if (scheduledStart) {
        await enqueue(
          deps.outbox,
          null,
          {
            type: 'billing.notify',
            organizationId: c.organizationId,
            dedupKey: `campaign-start-failed:${attempt.toString()}`,
            payload: {
              organizationId: c.organizationId.toString(),
              kind: 'campaign_start_failed',
              code,
            },
          },
          deps.now(),
        );
      }
    };
    const blocker = await campaignBlocker(deps, { ...c, pricedCategory: undefined as never });
    if (blocker) return fail('BLOCKED', blocker.message);
    const ev = await evaluateCampaign(deps, c);
    if (!ev.version) return fail('NO_PRICING', 'Message pricing is not configured yet');
    // Materialize (idempotent per attempt: unique {campaignId, launchAttemptId, contactId}).
    let total = 0n;
    let eligible = 0;
    for (let i = 0; i < ev.rows.length; i += MATERIALIZE_BATCH) {
      const docs = ev.rows.slice(i, i + MATERIALIZE_BATCH).map((r) => {
        const ok = !r.reason;
        if (ok) {
          total += r.price!.pricePaise;
          eligible++;
        }
        return {
          organizationId: c.organizationId,
          campaignId: c._id,
          launchAttemptId: attempt,
          contactId: r.contact._id,
          recipient: { phoneE164: r.contact.phoneE164 ?? '' },
          variables: r.variables,
          state: ok ? 'pending' : 'excluded',
          ...(ok ? {} : { exclusionReason: r.reason }),
          line: {
            generation: 0,
            amountPaise: ok ? r.price!.pricePaise : 0n,
            unitPriceMicroPaise: ok ? r.price!.unitPriceMicroPaise : 0n,
            pricingVersionId: ev.version!._id,
            category: ev.category,
            market: r.market,
            status: ok ? 'held' : 'released',
          },
          version: 0,
        };
      });
      try {
        await deps.campaigns.CampaignRecipient.insertMany(docs, { ordered: false });
      } catch (err) {
        const writeErrors = (err as { writeErrors?: { code?: number }[] }).writeErrors;
        if (!writeErrors?.every((w) => w.code === 11000) && !isDuplicateKeyError(err)) throw err;
      }
    }
    if (eligible === 0)
      return fail('EMPTY', 'No contact in this audience can receive the template');
    try {
      await moneyTxn(deps.billing, async (session) => {
        const fresh = await deps.campaigns.Campaign.findOne(
          { _id: c._id, organizationId: c.organizationId },
          null,
          { session },
        ).lean();
        if (!fresh || !fresh.launchAttemptId?.equals(attempt) || fresh.committedAttemptId)
          throw new PermanentJobError('stale launch');
        // The pinned pricing version must still be the effective one (BILLING_DESIGN §4.1).
        const sub = await findLiveSubscription(deps.billing, c.organizationId);
        const current = await resolvePricingVersion(deps.billing, {
          organizationId: c.organizationId,
          ...(sub ? { planCode: sub.planCode } : {}),
          at: deps.now(),
        });
        if (!current?._id.equals(ev.version!._id))
          throw new AppError('CONFLICT', 'Prices changed during launch; launch again');
        const wallet = await loadWallet(deps.billing, c.organizationId, session);
        if (wallet.reservationsBlocked)
          throw new AppError('SUBSCRIPTION_INACTIVE', 'Sending is blocked for this organization');
        const reservationId = new Types.ObjectId();
        if (total > 0n) {
          await postItemsInTxn(
            deps.billing,
            session,
            wallet,
            [
              {
                op: { type: 'RESERVE', amount: total },
                idempotencyKey: `reserve:campaign:${attempt.toString()}`,
                ref: {
                  kind: 'campaign',
                  id: c._id.toString(),
                  label: `Reserved for "${c.name.slice(0, 60)}"`,
                },
              },
            ],
            ctx,
          );
        }
        await deps.billing.billing.Reservation.create(
          [
            {
              _id: reservationId,
              organizationId: c.organizationId,
              walletId: wallet._id,
              kind: 'campaign',
              ref: { kind: 'campaign', id: c._id.toString() },
              totalPaise: total,
              heldPaise: total,
              settledLinePaise: 0n,
              releasedPaise: 0n,
              returnedPaise: 0n,
              pendingReconciliationPaise: 0n,
              lineCount: eligible,
              openLineCount: eligible,
              status: 'active',
              idempotencyKey: `campaign:${attempt.toString()}`,
            },
          ],
          { session },
        );
        campaignSM.assertTransition(fresh.status === 'paused' ? 'paused' : fresh.status, 'running');
        await deps.campaigns.Campaign.updateOne(
          { _id: c._id, organizationId: c.organizationId, version: fresh.version },
          {
            $set: {
              status: 'running',
              committedAttemptId: attempt,
              reservationId,
              pricedCategory: ev.category,
              startedAt: deps.now(),
              counters: { snapshot: ev.rows.length, eligible },
            },
            $unset: {
              launchAttemptId: '',
              launchStartedAt: '',
              lastLaunchError: '',
              pauseReason: '',
              pausedAt: '',
            },
            $inc: { version: 1 },
          },
          { session },
        );
        await recordAudit(
          deps.core,
          ctx,
          {
            action: 'campaign.launched',
            target: { kind: 'campaign', id: c._id.toString() },
            diff: { eligible, reservedPaise: total.toString(), by: p.by },
          },
          session,
          deps.now(),
        );
        await enqueueRun(deps, c, session, 'start');
      });
    } catch (err) {
      if (err instanceof AppError) {
        const shortfall =
          err.code === 'INSUFFICIENT_FUNDS'
            ? total -
              big(
                (
                  await deps.billing.billing.Wallet.findOne({
                    organizationId: c.organizationId,
                  }).lean()
                )?.available,
              )
            : undefined;
        return fail(err.code, err.message, shortfall && shortfall > 0n ? shortfall : undefined);
      }
      if (err instanceof PermanentJobError) return;
      throw err;
    }
  });
}

// ---------------------------------------------------------------- runner

function accountRef(deps: CampaignDeps, c: CampaignDoc) {
  return campaignRefs(deps, c).then(async ({ template, number }) => {
    const acc = number
      ? await deps.wa.WhatsAppAccount.findOne({
          _id: number.accountId,
          organizationId: c.organizationId,
        }).lean()
      : null;
    return { template, number, acc };
  });
}

/** CAM-014 recovery: expired dispatch leases are fenced, then requeued or marked unknown. */
async function recoverLeases(deps: CampaignDeps, c: CampaignDoc, ctx: RequestContext) {
  const now = deps.now();
  const stuck = await deps.campaigns.CampaignRecipient.find({
    organizationId: c.organizationId,
    campaignId: c._id,
    launchAttemptId: c.committedAttemptId!,
    state: 'dispatching',
    dispatchLeaseUntil: trusted({ $lt: now }),
  })
    .limit(200)
    .lean();
  for (const r of stuck) {
    const lease = randomUUID();
    const fenced = await deps.campaigns.CampaignRecipient.updateOne(
      {
        _id: r._id,
        organizationId: c.organizationId,
        dispatchLeaseId: r.dispatchLeaseId!,
        state: 'dispatching',
      },
      { $set: { dispatchLeaseId: lease }, $inc: { version: 1 } },
    );
    if (fenced.modifiedCount !== 1) continue;
    const msg = r.messageId
      ? await deps.campaigns.Message.findOne({
          _id: r.messageId,
          organizationId: c.organizationId,
        }).lean()
      : null;
    if (msg?.dispatch.attemptAt && !msg.providerMessageId && msg.status === 'queued') {
      // MSG-005: the provider may have accepted it; never resend.
      await moneyTxn(deps.billing, async (session) => {
        await deps.campaigns.Message.updateOne(
          { _id: msg._id, organizationId: c.organizationId, status: 'queued' },
          {
            $set: { status: 'unknown' },
            $push: { statusHistory: { status: 'unknown', at: now } },
            $inc: { version: 1 },
          },
          { session },
        );
        await deps.campaigns.CampaignRecipient.updateOne(
          { _id: r._id, organizationId: c.organizationId, dispatchLeaseId: lease },
          {
            $set: { state: 'submitted' },
            $unset: { dispatchLeaseId: '', dispatchLeaseUntil: '' },
            $inc: { version: 1 },
          },
          { session },
        );
        await markPendingReconciliationInTxn(
          deps,
          session,
          c.organizationId,
          c.reservationId!,
          r,
          new Date(now.getTime() + RECONCILIATION_WINDOW_MS),
        );
      });
    } else if (msg && msg.status !== 'queued') {
      await deps.campaigns.CampaignRecipient.updateOne(
        { _id: r._id, organizationId: c.organizationId, dispatchLeaseId: lease },
        {
          $set: { state: 'submitted' },
          $unset: { dispatchLeaseId: '', dispatchLeaseUntil: '' },
          $inc: { version: 1 },
        },
      );
    } else {
      await deps.campaigns.CampaignRecipient.updateOne(
        { _id: r._id, organizationId: c.organizationId, dispatchLeaseId: lease },
        {
          $set: { state: 'pending' },
          $unset: { dispatchLeaseId: '', dispatchLeaseUntil: '' },
          $inc: { version: 1 },
        },
      );
    }
  }
  void ctx;
}

/** One batch of the runner (LLD §8). Re-enqueues itself while work remains (fair round-robin). */
export async function runBatch(
  deps: CampaignDeps,
  p: { organizationId: Types.ObjectId; campaignId: string },
  correlationId: string,
) {
  const ctx = sys('campaign-runner', p.organizationId, correlationId);
  return runWithContext(ctx, async () => {
    const found = await loadCampaignSys(deps, p.organizationId, p.campaignId);
    if (
      !found ||
      found.status !== 'running' ||
      !found.committedAttemptId ||
      !found.reservationId ||
      found.repricing?.state
    )
      return;
    let c: CampaignDoc = found;
    const blocker = await campaignBlocker(deps, c);
    if (blocker) {
      await pauseWith(deps, c, blocker.reason, ctx);
      return;
    }
    await recoverLeases(deps, c, ctx);
    const now = deps.now();
    const batchSize = deps.batchSize ?? 50;
    const candidates = await deps.campaigns.CampaignRecipient.find({
      organizationId: c.organizationId,
      campaignId: c._id,
      launchAttemptId: c.committedAttemptId!,
      state: 'pending',
      $or: [{ retryAt: trusted({ $exists: false }) }, { retryAt: trusted({ $lte: now }) }],
    })
      .sort({ _id: 1 })
      .limit(batchSize)
      .lean();
    const lease = randomUUID();
    const leaseUntil = new Date(now.getTime() + LEASE_MS);
    if (candidates.length) {
      await deps.campaigns.CampaignRecipient.updateMany(
        {
          organizationId: c.organizationId,
          _id: trusted({ $in: candidates.map((r) => r._id) }),
          state: 'pending',
        },
        {
          $set: { state: 'dispatching', dispatchLeaseId: lease, dispatchLeaseUntil: leaseUntil },
          $inc: { version: 1 },
        },
      );
    }
    const claimed = await deps.campaigns.CampaignRecipient.find({
      organizationId: c.organizationId,
      campaignId: c._id,
      dispatchLeaseId: lease,
      state: 'dispatching',
    }).lean();
    const { template, number, acc } = await accountRef(deps, c);
    if (!template || !number || !acc) throw new PermanentJobError('campaign references missing');
    const category = template.providerCategory ?? template.category;
    const suppressed = await suppressedHashes(
      deps,
      c.organizationId,
      await deps.contacts.contacts.Contact.find(
        {
          organizationId: c.organizationId,
          _id: trusted({ $in: claimed.map((r) => r.contactId) }),
        },
        { phoneHash: 1 },
      ).lean(),
    );
    const releases: LineClose[] = [];
    const exclusions: { r: CampaignRecipientDoc; reason: ExclusionReason }[] = [];
    let lastStatusCheck = Date.now();
    const minIntervalMs = 1000 / Math.max(1, number.throughputLimitMps); // WA-011 per-number rate (per process until Redis)
    let attempted = 0;
    for (const r of claimed) {
      // CAM-008: a pause or cancel takes effect within the batch.
      if (Date.now() - lastStatusCheck > 2000) {
        lastStatusCheck = Date.now();
        const s = await deps.campaigns.Campaign.findOne(
          { _id: c._id, organizationId: c.organizationId },
          { status: 1 },
        ).lean();
        if (s?.status !== 'running') break;
      }
      // Recipient-level guards with fresh reads (MSG-008, CRM-011).
      const contact = await deps.contacts.contacts.Contact.findOne({
        _id: r.contactId,
        organizationId: c.organizationId,
      }).lean();
      const reason = contact
        ? exclusionFor(contact, !!contact.phoneHash && suppressed.has(contact.phoneHash), category)
        : 'erased';
      if (reason) {
        exclusions.push({ r, reason });
        continue;
      }
      attempted++;
      await sendOne(deps, c, r, lease, { template, number, acc, category }, releases);
      await new Promise((res) => setTimeout(res, minIntervalMs));
    }
    // Batched releases for exclusions and definitive failures (T4).
    if (exclusions.length || releases.length) {
      await moneyTxn(deps.billing, async (session) => {
        for (const { r, reason } of exclusions) {
          await deps.campaigns.CampaignRecipient.updateOne(
            { _id: r._id, organizationId: c.organizationId, dispatchLeaseId: lease },
            {
              $set: { state: 'excluded', exclusionReason: reason },
              $unset: { dispatchLeaseId: '', dispatchLeaseUntil: '' },
              $inc: { version: 1 },
            },
            { session },
          );
        }
        await closeLinesInTxn(deps, session, ctx, c.organizationId, c.reservationId!, [
          ...exclusions.map(({ r }) => ({ recipient: r, kind: 'release' as const })),
          ...releases,
        ]);
      });
    }
    // Leftover claims (paused mid-batch) go back to pending.
    await deps.campaigns.CampaignRecipient.updateMany(
      {
        organizationId: c.organizationId,
        campaignId: c._id,
        dispatchLeaseId: lease,
        state: 'dispatching',
      },
      {
        $set: { state: 'pending' },
        $unset: { dispatchLeaseId: '', dispatchLeaseUntil: '' },
        $inc: { version: 1 },
      },
    );
    const after = await loadCampaignSys(deps, p.organizationId, p.campaignId);
    if (!after || after.status !== 'running') return;
    c = after;
    if (attempted) await autoPauseOnFailures(deps, c, ctx);
    const remaining = await deps.campaigns.CampaignRecipient.findOne(
      {
        organizationId: c.organizationId,
        campaignId: c._id,
        launchAttemptId: c.committedAttemptId!,
        state: trusted({ $in: ['pending', 'dispatching'] }) as unknown as 'pending',
      },
      { retryAt: 1 },
    )
      .sort({ retryAt: 1 })
      .lean();
    if (remaining) {
      const at =
        remaining.retryAt && remaining.retryAt > deps.now() ? remaining.retryAt : undefined;
      await enqueueRun(deps, c, null, `${lease}`, at);
      return;
    }
    await moneyTxn(deps.billing, async (session) => {
      const res = await deps.campaigns.Campaign.updateOne(
        { _id: c._id, organizationId: c.organizationId, status: 'running' },
        { $set: { status: 'completed', completedAt: deps.now() }, $inc: { version: 1 } },
        { session },
      );
      if (res.modifiedCount === 1) {
        await recordAudit(
          deps.core,
          ctx,
          { action: 'campaign.completed', target: { kind: 'campaign', id: c._id.toString() } },
          session,
          deps.now(),
        );
      }
    });
    await maybeFinanciallyClose(deps, c.organizationId, c._id);
  });
}

async function sendOne(
  deps: CampaignDeps,
  c: CampaignDoc,
  r: CampaignRecipientDoc,
  lease: string,
  refs: {
    template: NonNullable<Awaited<ReturnType<typeof campaignRefs>>['template']>;
    number: NonNullable<Awaited<ReturnType<typeof campaignRefs>>['number']>;
    acc: { wabaId: string; _id: Types.ObjectId };
    category: string;
  },
  releases: LineClose[],
) {
  const org = c.organizationId;
  const now = deps.now();
  // MSG-007: one message per recipient (reused when an earlier claim never reached the provider).
  let msg = await deps.campaigns.Message.findOne({
    organizationId: org,
    idempotencyKey: `campaign:${r._id.toString()}`,
  }).lean();
  if (!msg) {
    const id = new Types.ObjectId();
    try {
      const created = (
        await deps.campaigns.Message.create([
          {
            _id: id,
            organizationId: org,
            contactId: r.contactId,
            numberId: refs.number._id,
            provider: deps.providerName,
            recipient: { phoneE164: r.recipient.phoneE164 },
            direction: 'out',
            type: 'template',
            templateRef: {
              id: refs.template._id,
              name: refs.template.name,
              language: refs.template.language,
              category: refs.category,
            },
            params: r.variables,
            origin: { kind: 'campaign', refId: c._id, recipientId: r._id },
            idempotencyKey: `campaign:${r._id.toString()}`,
            status: 'queued',
            statusHistory: [{ status: 'queued', at: now }],
            billing: {
              pricingVersionId: r.line.pricingVersionId,
              category: r.line.category,
              market: r.line.market,
              pricePaise: big(r.line.amountPaise),
              settlementState: 'none',
            },
            dispatch: { callbackData: id.toString() },
          },
        ])
      ).map((d) => d.toObject());
      msg = created[0] ?? null;
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
      msg = await deps.campaigns.Message.findOne({
        organizationId: org,
        idempotencyKey: `campaign:${r._id.toString()}`,
      }).lean();
    }
  }
  msg ??= null;
  if (!msg) return;
  if (msg.status !== 'queued' || msg.dispatch.attemptAt) {
    // Already attempted (crash after the call): never resend (MSG-005).
    await deps.campaigns.CampaignRecipient.updateOne(
      { _id: r._id, organizationId: org, dispatchLeaseId: lease },
      {
        $set: { state: 'submitted', messageId: msg._id },
        $unset: { dispatchLeaseId: '', dispatchLeaseUntil: '' },
        $inc: { version: 1 },
      },
    );
    return;
  }
  // Persist the attempt BEFORE the provider call, fenced on the lease.
  const fenced = await deps.campaigns.CampaignRecipient.updateOne(
    { _id: r._id, organizationId: org, dispatchLeaseId: lease, state: 'dispatching' },
    { $set: { messageId: msg._id }, $inc: { version: 1 } },
  );
  if (fenced.modifiedCount !== 1) return;
  await deps.campaigns.Message.updateOne(
    { _id: msg._id, organizationId: org, status: 'queued' },
    { $set: { 'dispatch.attemptAt': now, 'dispatch.leaseId': lease } },
  );
  let result: SendResult;
  try {
    result = await deps.provider.sendTemplate(
      // The meta-cloud adapter (not built; live sending is approval-gated) will also need the
      // decrypted access token here (WA-005).
      {
        provider: deps.providerName,
        wabaId: refs.acc.wabaId,
        phoneNumberId: refs.number.phoneNumberId,
      },
      r.recipient.phoneE164,
      { name: refs.template.name, language: refs.template.language },
      r.variables,
      msg.dispatch.callbackData,
    );
  } catch {
    result = { kind: 'ambiguous', reason: 'adapter error' };
  }
  const at = deps.now();
  if (result.kind === 'accepted') {
    await moneyTxn(deps.billing, async (session) => {
      await deps.campaigns.Message.updateOne(
        { _id: msg._id, organizationId: org, status: 'queued' },
        {
          $set: { status: 'submitted', providerMessageId: result.providerMessageId },
          $push: { statusHistory: { status: 'submitted', at } },
          $inc: { version: 1 },
        },
        { session },
      );
      await deps.campaigns.CampaignRecipient.updateOne(
        { _id: r._id, organizationId: org, dispatchLeaseId: lease },
        {
          $set: {
            state: 'submitted',
            'line.deadlineAt': new Date(at.getTime() + DELIVERY_WAIT_MS),
          },
          $unset: { dispatchLeaseId: '', dispatchLeaseUntil: '' },
          $inc: { version: 1 },
        },
        { session },
      );
    });
    await emitMockStatuses(deps, c, refs, r, msg._id.toString(), result.providerMessageId);
  } else if (result.kind === 'not_accepted' && result.retryable) {
    await deps.campaigns.Message.updateOne(
      { _id: msg._id, organizationId: org, status: 'queued' },
      { $unset: { 'dispatch.attemptAt': '', 'dispatch.leaseId': '' } },
    );
    await deps.campaigns.CampaignRecipient.updateOne(
      { _id: r._id, organizationId: org, dispatchLeaseId: lease },
      {
        $set: { state: 'pending', retryAt: new Date(at.getTime() + RETRY_BACKOFF_MS) },
        $unset: { dispatchLeaseId: '', dispatchLeaseUntil: '' },
        $inc: { version: 1 },
      },
    );
  } else if (result.kind === 'not_accepted') {
    await deps.campaigns.Message.updateOne(
      { _id: msg._id, organizationId: org, status: 'queued' },
      {
        $set: {
          status: 'failed',
          error: { class: result.errorClass, code: result.code },
          'billing.settlementState': 'released',
        },
        $push: { statusHistory: { status: 'failed', at } },
        $inc: { version: 1 },
      },
    );
    await deps.campaigns.CampaignRecipient.updateOne(
      { _id: r._id, organizationId: org, dispatchLeaseId: lease },
      {
        $set: { state: 'done' },
        $unset: { dispatchLeaseId: '', dispatchLeaseUntil: '' },
        $inc: { version: 1 },
      },
    );
    releases.push({ recipient: r, kind: 'release' });
  } else {
    // MSG-005: ambiguous → unknown, line held for the reconciliation window; never resent.
    await moneyTxn(deps.billing, async (session) => {
      await deps.campaigns.Message.updateOne(
        { _id: msg._id, organizationId: org, status: 'queued' },
        {
          $set: { status: 'unknown' },
          $push: { statusHistory: { status: 'unknown', at } },
          $inc: { version: 1 },
        },
        { session },
      );
      await deps.campaigns.CampaignRecipient.updateOne(
        { _id: r._id, organizationId: org, dispatchLeaseId: lease },
        {
          $set: { state: 'submitted' },
          $unset: { dispatchLeaseId: '', dispatchLeaseUntil: '' },
          $inc: { version: 1 },
        },
        { session },
      );
      await markPendingReconciliationInTxn(
        deps,
        session,
        org,
        c.reservationId!,
        r,
        new Date(at.getTime() + RECONCILIATION_WINDOW_MS),
      );
    });
    // The mock still reports outcomes, correlated by callback data (MSG-003).
    await emitMockStatuses(
      deps,
      c,
      refs,
      r,
      msg._id.toString(),
      `wamid.MOCKAMB${msg._id.toString()}`,
    );
  }
}

/** Mock provider only: queue the status webhooks Meta would send (signed by the delivery job). */
async function emitMockStatuses(
  deps: CampaignDeps,
  c: CampaignDoc,
  refs: { number: { phoneNumberId: string }; category: string },
  r: CampaignRecipientDoc,
  messageId: string,
  providerMessageId: string,
) {
  if (deps.providerName !== 'mock') return;
  const seq = mockStatusSequence({ to: r.recipient.phoneE164, category: refs.category as never });
  const base = deps.now().getTime();
  for (const [i, s] of seq.entries()) {
    const payload = metaStatusPayload({
      phoneNumberId: refs.number.phoneNumberId,
      providerMessageId,
      recipient: r.recipient.phoneE164.replace(/\D/g, ''),
      status: s.status,
      at: new Date(base + (i + 1) * 1000),
      callbackData: messageId,
      ...(s.billable !== undefined ? { billable: s.billable } : {}),
      ...(s.category ? { category: s.category } : {}),
      ...(s.errorCode ? { errorCode: s.errorCode } : {}),
    });
    await enqueue(
      deps.outbox,
      null,
      {
        type: 'mock.meta_webhook',
        organizationId: c.organizationId,
        dedupKey: `mock-status:${messageId}:${s.status}`,
        payload: { body: JSON.stringify(payload) },
        availableAt: new Date(base + (deps.mockStatusDelayMs ?? 500) * (i + 1)),
      },
      deps.now(),
    );
  }
}

/** CAM-016: auto-pause when failures exceed the threshold (default 20 % over 200 attempts). */
async function autoPauseOnFailures(deps: CampaignDeps, c: CampaignDoc, ctx: RequestContext) {
  const agg = await deps.campaigns.Message.aggregate<{ _id: string; n: number }>([
    { $match: { organizationId: c.organizationId, 'origin.refId': c._id } },
    { $group: { _id: '$status', n: { $sum: 1 } } },
  ]);
  const total = agg.reduce((s, x) => s + x.n, 0);
  const failed = agg.find((x) => x._id === 'failed')?.n ?? 0;
  if (total >= FAILURE_PAUSE.minAttempts && failed / total > FAILURE_PAUSE.ratio) {
    await pauseWith(deps, c, 'high_failure_rate', ctx);
  }
}

/** Completed/cancelled/failed with every line closed → financially_closed (SM-001). */
export async function maybeFinanciallyClose(
  deps: CampaignDeps,
  org: Types.ObjectId,
  campaignId: Types.ObjectId,
) {
  const c = await deps.campaigns.Campaign.findOne({ _id: campaignId, organizationId: org }).lean();
  if (!c || !['completed', 'cancelled', 'failed'].includes(c.status) || !c.reservationId) return;
  const res = await deps.billing.billing.Reservation.findOne(
    { _id: c.reservationId, organizationId: org },
    { openLineCount: 1 },
  ).lean();
  if (res && res.openLineCount > 0) return;
  await deps.campaigns.Campaign.updateOne(
    { _id: c._id, organizationId: org, status: c.status, version: c.version },
    { $set: { status: 'financially_closed' }, $inc: { version: 1 } },
  );
}

/** After cancel: release every never-submitted line in batches (BILL-015), then close if possible. */
export async function finishCancelled(
  deps: CampaignDeps,
  p: { organizationId: Types.ObjectId; campaignId: string },
  correlationId: string,
) {
  const ctx = sys('campaign-runner', p.organizationId, correlationId);
  await runWithContext(ctx, async () => {
    const c = await loadCampaignSys(deps, p.organizationId, p.campaignId);
    if (!c || c.status !== 'cancelled' || !c.committedAttemptId || !c.reservationId) return;
    for (;;) {
      const batch = await deps.campaigns.CampaignRecipient.find({
        organizationId: c.organizationId,
        campaignId: c._id,
        launchAttemptId: c.committedAttemptId,
        state: 'pending',
      })
        .limit(200)
        .lean();
      if (!batch.length) break;
      await moneyTxn(deps.billing, async (session) => {
        for (const r of batch) {
          await deps.campaigns.CampaignRecipient.updateOne(
            { _id: r._id, organizationId: c.organizationId, state: 'pending' },
            { $set: { state: 'excluded', exclusionReason: 'cancelled' }, $inc: { version: 1 } },
            { session },
          );
        }
        await closeLinesInTxn(
          deps,
          session,
          ctx,
          c.organizationId,
          c.reservationId!,
          batch.map((r) => ({ recipient: r, kind: 'release' as const })),
        );
      });
    }
    await maybeFinanciallyClose(deps, c.organizationId, c._id);
  });
}

// ---------------------------------------------------------------- statuses (MSG-002/003, BILL-014)

const RANK: Record<string, number> = {
  queued: 0,
  submitted: 1,
  unknown: 1,
  failed_unreconciled: 1,
  sent: 2,
  delivered: 3,
  read: 4,
};

export interface StatusChange {
  providerMessageId: string;
  status: string;
  timestamp: Date;
  callbackData?: string;
  billable?: boolean;
  pricingCategory?: string;
  errorCode?: string;
}

/**
 * Applies one status event inside the webhook-effect transaction. The organization and number
 * come from the stored number mapping (WA-008); the message must belong to both. Unknown
 * messages are parked for re-correlation (MSG-003). Returns the outcome for the event record.
 */
export async function applyMessageStatusInTxn(
  deps: CampaignDeps,
  session: ClientSession,
  ctx: RequestContext,
  mapping: { organizationId: Types.ObjectId; numberId: Types.ObjectId },
  change: StatusChange,
): Promise<'applied' | 'parked' | 'ignored'> {
  const org = mapping.organizationId;
  let msg = await deps.campaigns.Message.findOne(
    {
      organizationId: org,
      provider: deps.providerName,
      providerMessageId: change.providerMessageId,
    },
    null,
    { session },
  ).lean();
  if (!msg && change.callbackData && Types.ObjectId.isValid(change.callbackData)) {
    msg = await deps.campaigns.Message.findOne(
      { organizationId: org, 'dispatch.callbackData': change.callbackData },
      null,
      { session },
    ).lean();
  }
  if (!msg || !msg.numberId.equals(mapping.numberId)) {
    await deps.campaigns.ParkedStatus.create(
      [
        {
          provider: deps.providerName,
          providerMessageId: change.providerMessageId,
          ...(change.callbackData ? { callbackData: change.callbackData } : {}),
          organizationId: org,
          numberId: mapping.numberId,
          event: { ...change, timestamp: change.timestamp.toISOString() },
          firstSeenAt: deps.now(),
          attempts: 0,
        },
      ],
      { session },
    );
    return 'parked';
  }
  const now = deps.now();
  const set: Record<string, unknown> = {};
  if (!msg.providerMessageId) set.providerMessageId = change.providerMessageId;
  const cur = RANK[msg.status] ?? 0;
  let next = msg.status;
  if (change.status === 'failed') {
    if (cur < RANK.delivered! && msg.status !== 'failed') next = 'failed';
  } else if (
    RANK[change.status] !== undefined &&
    RANK[change.status]! > cur &&
    msg.status !== 'failed'
  ) {
    next = change.status as typeof msg.status;
  } else if (
    msg.status === 'failed' &&
    (change.status === 'delivered' || change.status === 'read')
  ) {
    next = change.status; // correction: provider reports delivery after failure
  }
  if (next !== msg.status) set.status = next;
  if (change.errorCode && next === 'failed')
    set.error = { class: 'provider', code: change.errorCode.slice(0, 20) };
  // Billing (BILL-014): only delivered/read events carry the billable decision; `sent` is ignored.
  let lineAction: 'settle' | 'release' | null = null;
  if (
    (change.status === 'delivered' || change.status === 'read') &&
    change.billable !== undefined &&
    msg.billing.settlementState === 'none'
  ) {
    if (change.billable) {
      set['billing.settlementState'] = 'pending';
      set['billing.billable'] = true;
      if (change.pricingCategory)
        set['billing.providerCategory'] = change.pricingCategory.toLowerCase();
      lineAction = 'settle';
    } else {
      set['billing.settlementState'] = 'released';
      set['billing.billable'] = false;
      lineAction = 'release';
    }
  } else if (next === 'failed' && msg.billing.settlementState === 'none') {
    set['billing.settlementState'] = 'released';
    lineAction = 'release';
  }
  await deps.campaigns.Message.updateOne(
    { _id: msg._id, organizationId: org, version: msg.version },
    {
      $set: set,
      $push: {
        statusHistory: {
          $each: [{ status: change.status, at: now, providerAt: change.timestamp }],
          $slice: -20,
        },
      },
      $inc: { version: 1 },
    },
    { session },
  );
  const recipient = await deps.campaigns.CampaignRecipient.findOne(
    { _id: msg.origin.recipientId, organizationId: org },
    null,
    { session },
  ).lean();
  if (recipient && ['delivered', 'read', 'failed'].includes(next) && recipient.state !== 'done') {
    await deps.campaigns.CampaignRecipient.updateOne(
      { _id: recipient._id, organizationId: org },
      { $set: { state: 'done' }, $inc: { version: 1 } },
      { session },
    );
  }
  const campaign = await deps.campaigns.Campaign.findOne(
    { _id: msg.origin.refId, organizationId: org },
    { reservationId: 1 },
    { session },
  ).lean();
  if (lineAction === 'release' && recipient && campaign?.reservationId) {
    await closeLinesInTxn(deps, session, ctx, org, campaign.reservationId, [
      { recipient, kind: 'release' },
    ]);
  }
  if (lineAction === 'settle') {
    // Batched settlement per organization (BILLING_DESIGN §5.1).
    await enqueue(
      deps.outbox,
      session,
      {
        type: 'billing.settle',
        organizationId: org,
        // One job per billable message: a run settles every pending message of the organization, so
        // later jobs find nothing left (BullMQ deduplication replaces this once Redis exists).
        dedupKey: `settle:${msg._id.toString()}`,
        payload: { organizationId: org.toString() },
      },
      now,
    );
  }
  if (lineAction === 'release' && campaign) {
    await enqueue(
      deps.outbox,
      session,
      {
        type: 'campaign.check_close',
        organizationId: org,
        dedupKey: `check-close:${msg._id.toString()}`,
        payload: { organizationId: org.toString(), campaignId: campaign._id.toString() },
      },
      now,
    );
  }
  return 'applied';
}

/** Batched settlement for one organization (≤ 150 messages per transaction). */
export async function settlePending(
  deps: CampaignDeps,
  org: Types.ObjectId,
  correlationId: string,
) {
  const ctx = sys('billing-settlement', org, correlationId);
  return runWithContext(ctx, async () => {
    let settled = 0;
    const campaigns = new Set<string>();
    for (;;) {
      const batch = await deps.campaigns.Message.find({
        organizationId: org,
        'billing.settlementState': 'pending',
      })
        .limit(SETTLEMENT_BATCH)
        .lean();
      if (!batch.length) break;
      try {
        await moneyTxn(deps.billing, async (session) => {
          const byReservation = new Map<string, LineClose[]>();
          for (const m of batch) {
            const ok = await deps.campaigns.Message.updateOne(
              { _id: m._id, organizationId: org, 'billing.settlementState': 'pending' },
              { $set: { 'billing.settlementState': 'settled' }, $inc: { version: 1 } },
              { session },
            );
            if (ok.modifiedCount !== 1) continue;
            const r = await deps.campaigns.CampaignRecipient.findOne(
              { _id: m.origin.recipientId, organizationId: org },
              null,
              { session },
            ).lean();
            const c = await deps.campaigns.Campaign.findOne(
              { _id: m.origin.refId, organizationId: org },
              { reservationId: 1 },
              { session },
            ).lean();
            if (!r || !c?.reservationId) continue;
            campaigns.add(c._id.toString());
            const k = c.reservationId.toString();
            byReservation.set(k, [
              ...(byReservation.get(k) ?? []),
              {
                recipient: r,
                kind: 'settle',
                messageId: m._id.toString(),
                ...(m.billing.providerCategory
                  ? { providerCategory: m.billing.providerCategory }
                  : {}),
              },
            ]);
          }
          for (const [resId, closes] of byReservation) {
            await closeLinesInTxn(deps, session, ctx, org, new Types.ObjectId(resId), closes);
          }
        });
        settled += batch.length;
      } catch (err) {
        if (isLedgerReplay(err)) {
          // One message was settled by another path; settle the rest one by one next time.
          deps.log?.warn({ org: org.toString() }, 'settlement replay; retrying per message');
          for (const m of batch) {
            try {
              await moneyTxn(deps.billing, async (session) => {
                const ok = await deps.campaigns.Message.updateOne(
                  { _id: m._id, organizationId: org, 'billing.settlementState': 'pending' },
                  { $set: { 'billing.settlementState': 'settled' } },
                  { session },
                );
                if (ok.modifiedCount !== 1) return;
                const r = await deps.campaigns.CampaignRecipient.findOne(
                  { _id: m.origin.recipientId, organizationId: org },
                  null,
                  { session },
                ).lean();
                const c = await deps.campaigns.Campaign.findOne(
                  { _id: m.origin.refId, organizationId: org },
                  { reservationId: 1 },
                  { session },
                ).lean();
                if (r && c?.reservationId)
                  await closeLinesInTxn(deps, session, ctx, org, c.reservationId, [
                    { recipient: r, kind: 'settle', messageId: m._id.toString() },
                  ]);
              });
            } catch (e) {
              if (!isLedgerReplay(e)) throw e;
              await deps.campaigns.Message.updateOne(
                { _id: m._id, organizationId: org, 'billing.settlementState': 'pending' },
                { $set: { 'billing.settlementState': 'settled' } },
              );
            }
          }
          continue;
        }
        throw err;
      }
    }
    for (const id of campaigns) await maybeFinanciallyClose(deps, org, new Types.ObjectId(id));
    return { settled };
  });
}

/** MSG-003: re-correlate parked status events; flag those still unmatched after 15 min. */
export async function recorrelateParked(deps: CampaignDeps, correlationId: string) {
  const now = deps.now();
  const parked = await deps.campaigns.ParkedStatus.find({ flaggedAt: trusted({ $exists: false }) })
    .sort({ firstSeenAt: 1 })
    .limit(200)
    .lean();
  let matched = 0;
  for (const p of parked) {
    const ctx = sys('webhook-effects', p.organizationId, correlationId);
    const e = p.event as unknown as StatusChange & { timestamp: string };
    const done = await runWithContext(ctx, () =>
      moneyTxn(deps.billing, async (session) => {
        const del = await deps.campaigns.ParkedStatus.deleteOne({ _id: p._id }, { session });
        if (del.deletedCount !== 1) return false;
        const r = await applyMessageStatusInTxn(
          deps,
          session,
          ctx,
          { organizationId: p.organizationId, numberId: p.numberId },
          { ...e, timestamp: new Date(e.timestamp) },
        );
        if (r === 'parked') throw new Error('still unmatched');
        return true;
      }),
    ).catch(() => false);
    if (done) {
      matched++;
      continue;
    }
    const tooOld = now.getTime() - p.firstSeenAt.getTime() > 15 * 60_000;
    await deps.campaigns.ParkedStatus.updateOne(
      { _id: p._id },
      { $inc: { attempts: 1 }, ...(tooOld ? { $set: { flaggedAt: now } } : {}) },
    );
    if (tooOld) {
      await openCase(deps.billing, {
        kind: 'unmatched_status',
        dedupKey: `unmatched_status:${p.providerMessageId}`,
        organizationId: p.organizationId,
        refs: { providerMessageId: p.providerMessageId },
        openedBy: 'status-correlation',
      });
    }
  }
  return { matched };
}

// ---------------------------------------------------------------- TPL-008 re-pricing

/** Re-prices pending held lines in batches of 150 while the campaign is paused (BILLING_DESIGN §4.3). */
export async function runRepricing(
  deps: CampaignDeps,
  p: { organizationId: Types.ObjectId; campaignId: string },
  correlationId: string,
) {
  const ctx = sys('campaign-repricing', p.organizationId, correlationId);
  return runWithContext(ctx, async () => {
    const c = await loadCampaignSys(deps, p.organizationId, p.campaignId);
    if (!c?.repricing?.state || c.status !== 'paused' || !c.reservationId) return;
    const { category } = await campaignRefs(deps, c);
    if (!category) return;
    const g = c.lineGeneration;
    const sub = await findLiveSubscription(deps.billing, c.organizationId);
    const version = await resolvePricingVersion(deps.billing, {
      organizationId: c.organizationId,
      ...(sub ? { planCode: sub.planCode } : {}),
      at: deps.now(),
    });
    if (!version) return;
    // Wait for in-flight batches (none can start: the runner refuses while re-pricing).
    for (;;) {
      const batch = await deps.campaigns.CampaignRecipient.find({
        organizationId: c.organizationId,
        campaignId: c._id,
        launchAttemptId: c.committedAttemptId!,
        state: 'pending',
        'line.status': 'held',
        'line.generation': g,
      })
        .sort({ _id: 1 })
        .limit(150)
        .lean();
      if (!batch.length) break;
      try {
        await moneyTxn(deps.billing, async (session) => {
          let oldSum = 0n;
          let newSum = 0n;
          for (const r of batch) {
            const price = priceFromVersion(version, category, r.line.market);
            const res = await deps.campaigns.CampaignRecipient.updateOne(
              {
                _id: r._id,
                organizationId: c.organizationId,
                'line.generation': g,
                'line.status': 'held',
              },
              {
                $set: {
                  'line.generation': g + 1,
                  'line.amountPaise': price.pricePaise,
                  'line.unitPriceMicroPaise': price.unitPriceMicroPaise,
                  'line.pricingVersionId': version._id,
                  'line.category': category,
                },
                $inc: { version: 1 },
              },
              { session },
            );
            if (res.modifiedCount !== 1) continue;
            oldSum += big(r.line.amountPaise);
            newSum += price.pricePaise;
          }
          const key = `reprice:${c.reservationId!.toString()}:${g + 1}:${batch[0]!._id.toString()}:${batch[batch.length - 1]!._id.toString()}`;
          const items: PostItem[] = [];
          const ref = {
            kind: 'campaign',
            id: c._id.toString(),
            label: 'Re-priced (template category changed)',
          };
          if (oldSum > 0n)
            items.push({
              op: { type: 'RELEASE', amount: oldSum },
              idempotencyKey: `${key}:release`,
              ref,
            });
          if (newSum > 0n)
            items.push({
              op: { type: 'RESERVE', amount: newSum },
              idempotencyKey: `${key}:reserve`,
              ref,
            });
          if (items.length) {
            const wallet = await loadWallet(deps.billing, c.organizationId, session);
            await postItemsInTxn(deps.billing, session, wallet, items, ctx);
          }
          const resv = await deps.billing.billing.Reservation.findOne(
            { _id: c.reservationId!, organizationId: c.organizationId },
            null,
            { session },
          ).lean();
          await deps.billing.billing.Reservation.updateOne(
            { _id: resv!._id, organizationId: c.organizationId, version: resv!.version },
            {
              $set: {
                totalPaise: big(resv!.totalPaise) + newSum - oldSum,
                heldPaise: big(resv!.heldPaise) + newSum - oldSum,
                version: resv!.version + 1,
              },
            },
            { session },
          );
        });
      } catch (err) {
        if (err instanceof AppError && err.code === 'INSUFFICIENT_FUNDS') {
          await deps.campaigns.Campaign.updateOne(
            { _id: c._id, organizationId: c.organizationId },
            {
              $set: { 'repricing.state': 'blocked', pauseReason: 'repricing_needs_funds' },
              $inc: { version: 1 },
            },
          );
          return;
        }
        throw err;
      }
    }
    await moneyTxn(deps.billing, async (session) => {
      const res = await deps.campaigns.Campaign.updateOne(
        {
          _id: c._id,
          organizationId: c.organizationId,
          status: 'paused',
          'repricing.targetGeneration': g + 1,
        },
        {
          $set: { status: 'running', lineGeneration: g + 1, pricedCategory: category },
          $unset: { repricing: '', pauseReason: '', pausedAt: '' },
          $inc: { version: 1 },
        },
        { session },
      );
      if (res.modifiedCount === 1) await enqueueRun(deps, c, session, `repriced:${g + 1}`);
    });
  });
}

// ---------------------------------------------------------------- template category hook

/** TPL-008: pauses running and scheduled campaigns that use a template whose category changed. */
export async function pauseCampaignsForTemplateInTxn(
  deps: CampaignDeps,
  session: ClientSession,
  org: Types.ObjectId,
  templateId: Types.ObjectId,
) {
  const res = await deps.campaigns.Campaign.updateMany(
    {
      organizationId: org,
      templateId,
      status: trusted({ $in: ['running', 'scheduled'] }) as unknown as 'running',
    },
    {
      $set: { status: 'paused', pauseReason: 'template_category_changed', pausedAt: deps.now() },
      $inc: { version: 1 },
    },
    { session },
  );
  return res.modifiedCount;
}

// ---------------------------------------------------------------- maintenance (scheduler)

/**
 * Every minute: start due scheduled campaigns (or mark them missed), CAM-017 notices and
 * auto-cancel of long-paused campaigns, delivery/reconciliation deadlines of lines, re-correlation
 * of parked statuses.
 */
export async function runCampaignMaintenance(deps: CampaignDeps) {
  const now = deps.now();
  const correlationId = `campaign-maintenance:${now.getTime()}`;
  const platform: RequestContext = { actor: { kind: 'system', job: 'scheduler' }, correlationId };
  const out = { started: 0, missed: 0, cancelled: 0, released: 0 };
  const due = await runWithContext(platform, () =>
    deps.campaigns.Campaign.find({
      status: 'scheduled',
      'schedule.at': trusted({ $lte: now }),
      launchAttemptId: trusted({ $exists: false }),
    })
      .setOptions({ crossTenant: 'campaign scheduler' })
      .limit(100)
      .lean(),
  );
  for (const c of due) {
    const ctx = sys('campaign-scheduler', c.organizationId, correlationId);
    await runWithContext(ctx, async () => {
      if (now.getTime() - c.schedule!.at.getTime() > LATENESS_WINDOW_MS) {
        await deps.campaigns.Campaign.updateOne(
          { _id: c._id, organizationId: c.organizationId, status: 'scheduled', version: c.version },
          { $set: { status: 'failed_missed' }, $inc: { version: 1 } },
        );
        out.missed++;
        return;
      }
      try {
        await requestLaunch(deps, c, ctx);
        out.started++;
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
      }
    });
  }
  const paused = await runWithContext(platform, () =>
    deps.campaigns.Campaign.find({
      status: 'paused',
      pausedAt: trusted({ $lte: new Date(now.getTime() - (PAUSE_LIMIT_MS - PAUSE_NOTICE_MS)) }),
    })
      .setOptions({ crossTenant: 'paused campaign limit (CAM-017)' })
      .limit(100)
      .lean(),
  );
  for (const c of paused) {
    const ctx = sys('campaign-scheduler', c.organizationId, correlationId);
    await runWithContext(ctx, async () => {
      if (c.pausedAt!.getTime() <= now.getTime() - PAUSE_LIMIT_MS) {
        await moneyTxn(deps.billing, async (session) => {
          const res = await deps.campaigns.Campaign.updateOne(
            { _id: c._id, organizationId: c.organizationId, status: 'paused', version: c.version },
            {
              $set: {
                status: 'cancelled',
                completedAt: now,
                pauseReason: 'auto_cancelled_after_pause_limit',
              },
              $inc: { version: 1 },
            },
            { session },
          );
          if (res.modifiedCount !== 1) return;
          await recordAudit(
            deps.core,
            ctx,
            {
              action: 'campaign.auto_cancelled',
              target: { kind: 'campaign', id: c._id.toString() },
            },
            session,
            now,
          );
          if (c.committedAttemptId) {
            await enqueue(
              deps.outbox,
              session,
              {
                type: 'campaign.finish',
                organizationId: c.organizationId,
                dedupKey: `campaign-finish:${c._id.toString()}`,
                payload: {
                  organizationId: c.organizationId.toString(),
                  campaignId: c._id.toString(),
                },
              },
              now,
            );
          }
        });
        out.cancelled++;
      } else if (!c.pauseNoticeSentAt) {
        await deps.campaigns.Campaign.updateOne(
          { _id: c._id, organizationId: c.organizationId, version: c.version },
          { $set: { pauseNoticeSentAt: now }, $inc: { version: 1 } },
        );
        await enqueue(
          deps.outbox,
          null,
          {
            type: 'billing.notify',
            organizationId: c.organizationId,
            dedupKey: `campaign-pause-notice:${c._id.toString()}:${c.pausedAt!.getTime()}`,
            payload: {
              organizationId: c.organizationId.toString(),
              kind: 'campaign_auto_cancel_notice',
            },
          },
          now,
        );
      }
    });
  }
  // BILL-016 deadlines on campaign lines.
  const expired = await runWithContext(platform, () =>
    deps.campaigns.CampaignRecipient.find({
      'line.status': trusted({ $in: ['held', 'pending_reconciliation'] }) as unknown as 'held',
      'line.deadlineAt': trusted({ $lte: now }),
    })
      .setOptions({ crossTenant: 'line deadlines' })
      .limit(200)
      .lean(),
  );
  for (const r of expired) {
    const ctx = sys('billing-deadlines', r.organizationId, correlationId);
    await runWithContext(ctx, async () => {
      const c = await deps.campaigns.Campaign.findOne(
        { _id: r.campaignId, organizationId: r.organizationId },
        { reservationId: 1 },
      ).lean();
      if (!c?.reservationId) return;
      await moneyTxn(deps.billing, async (session) => {
        const fresh = await deps.campaigns.CampaignRecipient.findOne(
          { _id: r._id, organizationId: r.organizationId },
          null,
          { session },
        ).lean();
        if (
          !fresh ||
          !fresh.line.deadlineAt ||
          fresh.line.deadlineAt > now ||
          !['held', 'pending_reconciliation'].includes(fresh.line.status)
        )
          return;
        const unknown = fresh.line.status === 'pending_reconciliation';
        await closeLinesInTxn(deps, session, ctx, r.organizationId, c.reservationId!, [
          { recipient: fresh, kind: 'release' },
        ]);
        if (unknown && fresh.messageId) {
          await deps.campaigns.Message.updateOne(
            { _id: fresh.messageId, organizationId: r.organizationId, status: 'unknown' },
            {
              $set: { status: 'failed_unreconciled' },
              $push: { statusHistory: { status: 'failed_unreconciled', at: now } },
            },
            { session },
          );
        }
        await openCase(
          deps.billing,
          {
            kind: unknown ? 'unknown_outcome_expired' : 'delivery_wait_expired',
            dedupKey: `line_expired:${r._id.toString()}`,
            organizationId: r.organizationId,
            refs: { recipientId: r._id.toString(), campaignId: r.campaignId.toString() },
            openedBy: 'billing-deadlines',
          },
          session,
        );
      });
      out.released++;
      await maybeFinanciallyClose(deps, r.organizationId, r.campaignId);
    });
  }
  // Safety nets: pending settlements older than a minute and campaigns waiting to close.
  const pendingOrgs = await runWithContext(platform, () =>
    deps.campaigns.Message.distinct('organizationId', {
      'billing.settlementState': 'pending',
      updatedAt: trusted({ $lte: new Date(now.getTime() - 60_000) }),
    }).setOptions({ crossTenant: 'pending-settlement sweeper' }),
  );
  for (const org of pendingOrgs) await settlePending(deps, org, correlationId);
  const closing = await runWithContext(platform, () =>
    deps.campaigns.Campaign.find(
      { status: trusted({ $in: ['completed', 'cancelled', 'failed'] }) as unknown as 'completed' },
      { organizationId: 1 },
    )
      .setOptions({ crossTenant: 'financial close check' })
      .limit(200)
      .lean(),
  );
  for (const c of closing) {
    await runWithContext(sys('campaign-runner', c.organizationId, correlationId), () =>
      maybeFinanciallyClose(deps, c.organizationId, c._id),
    );
  }
  await recorrelateParked(deps, correlationId);
  return out;
}

// ---------------------------------------------------------------- report (CAM-010)

export async function campaignReport(deps: CampaignDeps, c: CampaignDoc) {
  const recipients = c.committedAttemptId
    ? await deps.campaigns.CampaignRecipient.aggregate<{
        _id: { state: string; reason?: string };
        n: number;
      }>([
        {
          $match: {
            organizationId: c.organizationId,
            campaignId: c._id,
            launchAttemptId: c.committedAttemptId,
          },
        },
        { $group: { _id: { state: '$state', reason: '$exclusionReason' }, n: { $sum: 1 } } },
      ])
    : [];
  const messages = c.committedAttemptId
    ? await deps.campaigns.Message.aggregate<{ _id: { status: string; code?: string }; n: number }>(
        [
          { $match: { organizationId: c.organizationId, 'origin.refId': c._id } },
          { $group: { _id: { status: '$status', code: '$error.code' }, n: { $sum: 1 } } },
        ],
      )
    : [];
  const count = (pred: (x: { _id: { state: string } }) => boolean) =>
    recipients.filter(pred).reduce((s, x) => s + x.n, 0);
  const msg = (s: string) =>
    messages.filter((x) => x._id.status === s).reduce((t, x) => t + x.n, 0);
  const excludedByReason: Record<string, number> = {};
  for (const x of recipients)
    if (x._id.state === 'excluded')
      excludedByReason[x._id.reason ?? 'other'] =
        (excludedByReason[x._id.reason ?? 'other'] ?? 0) + x.n;
  const failuresByCode: Record<string, number> = {};
  for (const x of messages)
    if (x._id.status === 'failed')
      failuresByCode[x._id.code ?? 'other'] = (failuresByCode[x._id.code ?? 'other'] ?? 0) + x.n;
  const reservation = c.reservationId
    ? await deps.billing.billing.Reservation.findOne({
        _id: c.reservationId,
        organizationId: c.organizationId,
      }).lean()
    : null;
  const settled = reservation
    ? big(reservation.settledLinePaise) - big(reservation.returnedPaise)
    : 0n;
  const queuedRecipients = count((x) => x._id.state === 'pending' || x._id.state === 'dispatching');
  return {
    snapshot: recipients.reduce((s, x) => s + x.n, 0),
    states: {
      excluded: count((x) => x._id.state === 'excluded'),
      queued: queuedRecipients + msg('queued'),
      submitted: msg('submitted'),
      sent: msg('sent'),
      delivered: msg('delivered'),
      read: msg('read'),
      failed: msg('failed'),
      unknown: msg('unknown'),
      notConfirmed: msg('failed_unreconciled'),
    },
    excludedByReason,
    failuresByCode,
    money: reservation
      ? {
          reservedPaise: big(reservation.totalPaise).toString(),
          chargedPaise: settled.toString(),
          returnedPaise: (
            big(reservation.releasedPaise) + big(reservation.returnedPaise)
          ).toString(),
          heldPaise: big(reservation.heldPaise).toString(),
          openLines: reservation.openLineCount,
        }
      : null,
  };
}

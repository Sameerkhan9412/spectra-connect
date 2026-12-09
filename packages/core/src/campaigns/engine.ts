import { randomUUID } from 'node:crypto';
import { isDuplicateKeyError, trusted } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import { metaStatusPayload, mockStatusSequence, type SendResult } from '@spectra/whatsapp';
import { Types, type ClientSession } from 'mongoose';
import { recordAudit } from '../audit';
import { openCase } from '../billing/cases';
import { queueFundsNotice } from '../billing/funds-notices';
import { applyLineOutcomeInTxn, lateSettleInTxn } from '../billing/reservations';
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
import { queueNotice } from '../notifications/service';
import { exclusionFor, suppressedHashes } from './audience';
import type { CampaignDeps } from './deps';
import { paceShared } from '../ratelimit/shared';
import { closeLinesInTxn, markPendingReconciliationInTxn, type LineClose } from './lines';
import type { CampaignDoc, CampaignRecipientDoc, ExclusionReason, MessageDoc } from './models';
import {
  campaignBlocker,
  campaignRefs,
  campaignSM,
  enqueueFinish,
  enqueueRun,
  evaluateCampaign,
  LATENESS_WINDOW_MS,
  requestLaunch,
} from './service';
import { providerAccountRef } from '../whatsapp/account-ref';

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

/** TEN-009: an organization suspension pauses its scheduled and running campaigns. */
export async function pauseCampaignsForSuspension(
  deps: CampaignDeps,
  organizationId: Types.ObjectId,
  ctx: RequestContext,
): Promise<number> {
  const active = await deps.campaigns.Campaign.find({
    organizationId,
    status: trusted({ $in: ['running', 'scheduled'] }) as unknown as 'running',
  }).lean();
  for (const c of active) await pauseWith(deps, c, 'org_suspended', ctx);
  return active.length;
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
    const rowsOf = {
      organizationId: c.organizationId,
      campaignId: c._id,
      launchAttemptId: attempt,
    };
    const fail = (code: string, message: string, shortfall?: bigint) =>
      failLaunch(deps, c, attempt, code, message, shortfall);
    try {
      // 5f-S01: approval re-checked when the job runs (edits and setting changes in between).
      const org = await deps.core.Organization.findById(c.organizationId, { settings: 1 }).lean();
      if (org?.settings.campaignApprovalRequired && c.approval?.state !== 'approved') {
        return await fail('NOT_APPROVED', 'This campaign needs approval before it can start');
      }
      const blocker = await campaignBlocker(deps, { ...c, pricedCategory: undefined as never });
      if (blocker) return await fail('BLOCKED', blocker.message);
      const ev = await evaluateCampaign(deps, c);
      if (!ev.version) return await fail('NO_PRICING', 'Message pricing is not configured yet');
      // D-066: a scheduled start re-checks the cost; above what the user authorized it pauses
      // and asks for approval (resuming approves the new cost).
      const authorized = c.schedule?.authorizedTotalPaise;
      if (p.by.startsWith('system:') && c.schedule) {
        // 6a1-B04a: schedules made before D-066 carry no authorized cost: ask first.
        if (!authorized || !/^[0-9]{1,20}$/.test(authorized)) {
          return await fail(
            'COST_APPROVAL_REQUIRED',
            'Review the current cost and resume the campaign to approve it before it starts.',
          );
        }
        const cost = ev.rows.reduce((t, r) => (r.reason ? t : t + r.price!.pricePaise), 0n);
        if (cost > BigInt(authorized)) {
          // 6a1-B04c: total cost (prices or audience); the user reviews either way.
          return await fail(
            'PRICE_INCREASED',
            `The cost rose since scheduling: it is now ${cost.toString()} paise, above the ${authorized} paise you authorized. Review and resume to approve.`,
          );
        }
      }
      // 5f-B01: evaluate once per run. Rows left by an earlier, uncommitted run of this attempt
      // are removed first, so the snapshot and the reserved total always describe the same rows.
      await deps.campaigns.CampaignRecipient.deleteMany(rowsOf);
      for (let i = 0; i < ev.rows.length; i += MATERIALIZE_BATCH) {
        const docs = ev.rows.slice(i, i + MATERIALIZE_BATCH).map((r) => {
          const ok = !r.reason;
          return {
            ...rowsOf,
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
        await deps.campaigns.CampaignRecipient.insertMany(docs, { ordered: false });
      }
      let total = 0n;
      await moneyTxn(deps.billing, async (session) => {
        const fresh = await deps.campaigns.Campaign.findOne(
          { _id: c._id, organizationId: c.organizationId },
          null,
          { session },
        ).lean();
        if (!fresh || !fresh.launchAttemptId?.equals(attempt) || fresh.committedAttemptId)
          throw new PermanentJobError('stale launch');
        // 5f-B01: the reserved total and line count come from the stored rows of this attempt.
        const sums = await deps.campaigns.CampaignRecipient.aggregate<{
          total: unknown;
          n: number;
        }>([
          { $match: { ...rowsOf, state: 'pending' } },
          { $group: { _id: null, total: { $sum: '$line.amountPaise' }, n: { $sum: 1 } } },
        ]).session(session);
        total = sums[0] ? big(sums[0].total) : 0n;
        const eligible = sums[0]?.n ?? 0;
        if (eligible === 0)
          throw new AppError('CONFLICT', 'No contact in this audience can receive the template');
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
        campaignSM.assertTransition(fresh.status, 'running');
        const moved = await deps.campaigns.Campaign.updateOne(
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
        if (moved.modifiedCount !== 1)
          throw new AppError('CONFLICT', 'The campaign changed during launch');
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
      if (err instanceof PermanentJobError) return;
      if (err instanceof AppError) {
        let shortfall: bigint | undefined;
        if (err.code === 'INSUFFICIENT_FUNDS') {
          const sums = await deps.campaigns.CampaignRecipient.aggregate<{ total: unknown }>([
            { $match: { ...rowsOf, state: 'pending' } },
            { $group: { _id: null, total: { $sum: '$line.amountPaise' } } },
          ]);
          const w = await deps.billing.billing.Wallet.findOne({
            organizationId: c.organizationId,
          }).lean();
          shortfall = (sums[0] ? big(sums[0].total) : 0n) - big(w?.available);
        }
        return fail(err.code, err.message, shortfall && shortfall > 0n ? shortfall : undefined);
      }
      throw err; // retried by the outbox; a dead launch is cleared by the stale-lock sweeper
    }
  });
}

/**
 * Ends a launch attempt that did not commit: drops its rows and clears the lock (5f-B10: never
 * touches an attempt that committed meanwhile).
 */
async function failLaunch(
  deps: CampaignDeps,
  c: CampaignDoc,
  attempt: Types.ObjectId,
  code: string,
  message: string,
  shortfall?: bigint,
) {
  const fresh = await deps.campaigns.Campaign.findOne(
    { _id: c._id, organizationId: c.organizationId },
    { committedAttemptId: 1, launchAttemptId: 1, status: 1, schedule: 1 },
  ).lean();
  if (
    !fresh ||
    fresh.committedAttemptId?.equals(attempt) ||
    !fresh.launchAttemptId?.equals(attempt)
  ) {
    return;
  }
  const scheduledStart =
    fresh.status === 'scheduled' || (fresh.status === 'paused' && !!fresh.schedule?.at);
  const to = scheduledStart
    ? code === 'INSUFFICIENT_FUNDS'
      ? 'failed_insufficient_funds'
      : 'paused'
    : fresh.status;
  const res = await deps.campaigns.Campaign.updateOne(
    {
      _id: c._id,
      organizationId: c.organizationId,
      launchAttemptId: attempt,
      committedAttemptId: trusted({ $exists: false }),
    },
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
  if (res.modifiedCount !== 1) return;
  await deps.campaigns.CampaignRecipient.deleteMany({
    organizationId: c.organizationId,
    campaignId: c._id,
    launchAttemptId: attempt,
  });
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
    } else if (msg && msg.status === 'failed' && r.line.status === 'held') {
      // 5f-B03: a definitive failure whose release did not commit (crash): release it now.
      await moneyTxn(deps.billing, async (session) => {
        const moved = await deps.campaigns.CampaignRecipient.updateOne(
          { _id: r._id, organizationId: c.organizationId, dispatchLeaseId: lease },
          {
            $set: { state: 'done' },
            $unset: { dispatchLeaseId: '', dispatchLeaseUntil: '' },
            $inc: { version: 1 },
          },
          { session },
        );
        if (moved.modifiedCount !== 1) return;
        await closeLinesInTxn(deps, session, ctx, c.organizationId, c.reservationId!, [
          { recipient: r, kind: 'release' },
        ]);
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
    const exclusions: { r: CampaignRecipientDoc; reason: ExclusionReason }[] = [];
    let lastStatusCheck = Date.now();
    // WA-011 per-number rate: spaced within this process, and capped per second across all
    // workers by a shared MongoDB counter (6c, D-074). Wall-clock time: limits are real time.
    const minIntervalMs = 1000 / Math.max(1, number.throughputLimitMps);
    const paceKey = `num:${number._id.toString()}`;
    let attempted = 0;
    const batchStarted = Date.now();
    for (const r of claimed) {
      // CAM-008: a pause or cancel takes effect within the batch.
      if (Date.now() - lastStatusCheck > 2000) {
        lastStatusCheck = Date.now();
        const s = await deps.campaigns.Campaign.findOne(
          { _id: c._id, organizationId: c.organizationId },
          { status: 1 },
        ).lean();
        if (s?.status !== 'running') break;
        // 5f-S07: campaign-level blockers are re-checked while a batch runs, not only at its start.
        const b = await campaignBlocker(deps, c);
        if (b) {
          await pauseWith(deps, c, b.reason, ctx);
          break;
        }
      }
      // Recipient-level guards with fresh reads (MSG-008, CRM-011).
      const contact = await deps.contacts.contacts.Contact.findOne({
        _id: r.contactId,
        organizationId: c.organizationId,
      }).lean();
      // 5f-S07: the number sent to must still be the contact's number (guards ran on the contact).
      const reason = !contact
        ? 'erased'
        : contact.phoneE164 !== r.recipient.phoneE164 && !contact.erasedAt
          ? 'invalid_number'
          : exclusionFor(
              contact,
              !!contact.phoneHash && suppressed.has(contact.phoneHash),
              category,
            );
      if (reason) {
        exclusions.push({ r, reason });
        continue;
      }
      if (deps.limits) {
        const ok = await paceShared(
          deps.limits,
          paceKey,
          number.throughputLimitMps,
          () => new Date(),
          (ms) => new Promise((res) => setTimeout(res, ms)),
        );
        // Budget not available within 30 s: stop this batch; its unsent rows go back to pending.
        if (!ok) break;
        // 6c-F7: after a wait, a pause or cancel made meanwhile wins, and the batch stays well
        // inside its dispatch lease (unsent rows go back to pending below).
        if (Date.now() - lastStatusCheck > 2000) {
          lastStatusCheck = Date.now();
          const s = await deps.campaigns.Campaign.findOne(
            { _id: c._id, organizationId: c.organizationId },
            { status: 1 },
          ).lean();
          if (s?.status !== 'running') break;
        }
        if (Date.now() - batchStarted > LEASE_MS / 2) break;
      }
      attempted++;
      const outcome = await sendOne(deps, c, r, lease, { template, number, acc, category }, ctx);
      if (outcome === 'media_failed') {
        // 5h-B01: header media cannot be prepared: pause (funds stay reserved, recoverable by
        // resume or cancel); this row and the rest of the batch go back to pending below.
        break;
      }
      await new Promise((res) => setTimeout(res, minIntervalMs));
    }
    // Batched releases for exclusions (T4). 5f-B05: only rows this batch still owns are released.
    if (exclusions.length) {
      await moneyTxn(deps.billing, async (session) => {
        const owned: LineClose[] = [];
        for (const { r, reason } of exclusions) {
          const res = await deps.campaigns.CampaignRecipient.updateOne(
            {
              _id: r._id,
              organizationId: c.organizationId,
              dispatchLeaseId: lease,
              state: 'dispatching',
            },
            {
              $set: { state: 'excluded', exclusionReason: reason },
              $unset: { dispatchLeaseId: '', dispatchLeaseUntil: '' },
              $inc: { version: 1 },
            },
            { session },
          );
          if (res.modifiedCount === 1) owned.push({ recipient: r, kind: 'release' });
        }
        await closeLinesInTxn(deps, session, ctx, c.organizationId, c.reservationId!, owned);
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
    if (after?.status === 'cancelled') {
      // 5f-B02: rows returned above must still be released by the cancel finisher.
      await enqueueFinish(deps, after, `after-batch:${lease}`);
    }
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
        // NOTIF-001: campaign completion notice, committed with the state change.
        await queueNotice(
          deps.outbox,
          session,
          {
            organizationId: c.organizationId,
            kind: 'campaign_completed',
            data: { campaignId: c._id.toString(), name: c.name },
            dedupKey: `campaign-completed:${c._id.toString()}`,
          },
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
    acc: {
      wabaId: string;
      _id: Types.ObjectId;
      provider?: 'mock' | 'meta-cloud';
      accessTokenEnc?: string;
    };
    category: string;
  },
  ctx: RequestContext,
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
    if (msg.status === 'failed') {
      // 5f-B03: release a definitive failure whose release did not commit.
      await moneyTxn(deps.billing, async (session) => {
        const moved = await deps.campaigns.CampaignRecipient.updateOne(
          { _id: r._id, organizationId: org, dispatchLeaseId: lease },
          {
            $set: { state: 'done', messageId: msg._id },
            $unset: { dispatchLeaseId: '', dispatchLeaseUntil: '' },
            $inc: { version: 1 },
          },
          { session },
        );
        if (moved.modifiedCount === 1) {
          await closeLinesInTxn(deps, session, ctx, org, c.reservationId!, [
            { recipient: r, kind: 'release' },
          ]);
        }
      });
      return;
    }
    if (msg.status === 'queued' && !msg.providerMessageId) {
      // 6c-F4 (MSG-005, D-070): attempted without a provider answer (a runner crashed after the
      // call): the outcome is unknown. Never resend; the line waits for reconciliation.
      await moneyTxn(deps.billing, async (session) => {
        const moved = await deps.campaigns.CampaignRecipient.updateOne(
          { _id: r._id, organizationId: org, dispatchLeaseId: lease },
          {
            $set: { state: 'submitted', messageId: msg._id },
            $unset: { dispatchLeaseId: '', dispatchLeaseUntil: '' },
            $inc: { version: 1 },
          },
          { session },
        );
        if (moved.modifiedCount !== 1) return;
        await deps.campaigns.Message.updateOne(
          { _id: msg._id, organizationId: org, status: 'queued' },
          {
            $set: { status: 'unknown' },
            $push: { statusHistory: { status: 'unknown', at: now } },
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
          new Date(now.getTime() + RECONCILIATION_WINDOW_MS),
        );
      });
      return;
    }
    await deps.campaigns.CampaignRecipient.updateOne(
      { _id: r._id, organizationId: org, dispatchLeaseId: lease },
      {
        $set: {
          state: 'submitted',
          messageId: msg._id,
          'line.deadlineAt': r.line.deadlineAt ?? new Date(now.getTime() + DELIVERY_WAIT_MS),
        },
        $unset: { dispatchLeaseId: '', dispatchLeaseUntil: '' },
        $inc: { version: 1 },
      },
    );
    return;
  }
  // TPL-005 / MEDIA-007 (5h): header media is uploaded (or taken from the cache) before the
  // attempt is persisted, so an upload failure never becomes an ambiguous send.
  const accRef = providerAccountRef(
    deps.billing.box,
    deps.providerName,
    refs.acc,
    refs.number.phoneNumberId,
  );
  let header: { type: 'image' | 'video' | 'document'; mediaId: string } | undefined;
  const h = refs.template.definition.header;
  if (h && h.type !== 'text') {
    // 5h-B01: never throw out of the batch (that stranded claimed rows and the run job). A
    // missing file pauses the campaign; a transient upload error is retried briefly, then pauses.
    let reason: string | null = null;
    if (!h.mediaRef || !deps.media) reason = 'media_unavailable';
    for (let i = 0; !reason && !header; i++) {
      try {
        header = {
          type: h.type,
          mediaId: await deps.media!.providerMediaId(org, h.mediaRef!, refs.number._id, accRef),
        };
      } catch (err) {
        if (err instanceof PermanentJobError) reason = 'media_unavailable';
        else if (i >= 2) reason = 'media_upload_failed';
        else await new Promise((res) => setTimeout(res, 1000 * 2 ** i));
      }
    }
    if (reason) {
      await pauseWith(deps, c, reason, ctx);
      return 'media_failed' as const;
    }
  }
  // 5h-B02: the lease is checked against the time after the (possibly slow) media upload.
  const fenceNow = deps.now();
  // Persist the attempt BEFORE the provider call, fenced on a live lease. The delivery-wait
  // deadline is set now as well, so a crash at any later point is caught by the deadline sweep
  // (5f-B03). A reused message gets the current line's billing snapshot (BILLING_DESIGN §4.3/6).
  const fenced = await deps.campaigns.CampaignRecipient.updateOne(
    {
      _id: r._id,
      organizationId: org,
      dispatchLeaseId: lease,
      state: 'dispatching',
      dispatchLeaseUntil: trusted({ $gt: fenceNow }),
    },
    {
      $set: {
        messageId: msg._id,
        'line.deadlineAt': new Date(fenceNow.getTime() + DELIVERY_WAIT_MS),
      },
      $inc: { version: 1 },
    },
  );
  if (fenced.modifiedCount !== 1) return;
  // 5f-S06: the attempt marker is claimed atomically; whoever sets it is the only sender.
  const claimed = await deps.campaigns.Message.updateOne(
    {
      _id: msg._id,
      organizationId: org,
      status: 'queued',
      'dispatch.attemptAt': trusted({ $exists: false }),
    },
    {
      $set: {
        'dispatch.attemptAt': now,
        'dispatch.leaseId': lease,
        'billing.pricingVersionId': r.line.pricingVersionId,
        'billing.category': r.line.category,
        'billing.market': r.line.market,
        'billing.pricePaise': big(r.line.amountPaise),
      },
    },
  );
  if (claimed.modifiedCount !== 1) return;
  let result: SendResult;
  try {
    result = await deps.provider.sendTemplate(
      accRef, // WA-005: carries the decrypted access token for the meta-cloud adapter
      r.recipient.phoneE164,
      { name: refs.template.name, language: refs.template.language },
      r.variables,
      msg.dispatch.callbackData,
      header,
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
    // 5f-B03: message, recipient and release commit together (no in-memory release queue).
    await moneyTxn(deps.billing, async (session) => {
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
        { session },
      );
      const moved = await deps.campaigns.CampaignRecipient.updateOne(
        { _id: r._id, organizationId: org, dispatchLeaseId: lease },
        {
          $set: { state: 'done' },
          $unset: { dispatchLeaseId: '', dispatchLeaseUntil: '' },
          $inc: { version: 1 },
        },
        { session },
      );
      // Fenced out by another runner: that runner's recovery releases it (status is failed).
      if (moved.modifiedCount === 1) {
        await closeLinesInTxn(deps, session, ctx, org, c.reservationId!, [
          { recipient: r, kind: 'release' },
        ]);
      }
    });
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
  await emitMockStatusesFor(deps, {
    organizationId: c.organizationId,
    phoneNumberId: refs.number.phoneNumberId,
    to: r.recipient.phoneE164,
    category: refs.category,
    messageId,
    providerMessageId,
  });
}

/** Generic mock status emission (campaign and inbox sends). */
export async function emitMockStatusesFor(
  deps: CampaignDeps,
  a: {
    organizationId: Types.ObjectId;
    phoneNumberId: string;
    to: string;
    category: string;
    messageId: string;
    providerMessageId: string;
  },
) {
  if (deps.providerName !== 'mock') return;
  const seq = mockStatusSequence({ to: a.to, category: a.category as never });
  const base = deps.now().getTime();
  for (const [i, st] of seq.entries()) {
    const payload = metaStatusPayload({
      phoneNumberId: a.phoneNumberId,
      providerMessageId: a.providerMessageId,
      recipient: a.to.replace(/\D/g, ''),
      status: st.status,
      at: new Date(base + (i + 1) * 1000),
      callbackData: a.messageId,
      ...(st.billable !== undefined ? { billable: st.billable } : {}),
      ...(st.category ? { category: st.category } : {}),
      ...(st.errorCode ? { errorCode: st.errorCode } : {}),
    });
    await enqueue(
      deps.outbox,
      null,
      {
        type: 'mock.meta_webhook',
        organizationId: a.organizationId,
        dedupKey: `mock-status:${a.messageId}:${st.status}`,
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
    // 5f-B02: rows a runner still holds are recovered (expired lease) or finished later.
    await recoverLeases(deps, c, ctx);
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
        const owned: LineClose[] = [];
        for (const r of batch) {
          const res = await deps.campaigns.CampaignRecipient.updateOne(
            { _id: r._id, organizationId: c.organizationId, state: 'pending' },
            { $set: { state: 'excluded', exclusionReason: 'cancelled' }, $inc: { version: 1 } },
            { session },
          );
          // 5f-B05: only rows still pending (not claimed by a runner meanwhile) are released.
          if (res.modifiedCount === 1) owned.push({ recipient: r, kind: 'release' });
        }
        await closeLinesInTxn(deps, session, ctx, c.organizationId, c.reservationId!, owned);
      });
    }
    const live = await deps.campaigns.CampaignRecipient.findOne(
      {
        organizationId: c.organizationId,
        campaignId: c._id,
        launchAttemptId: c.committedAttemptId,
        state: 'dispatching',
      },
      { dispatchLeaseUntil: 1 },
    )
      .sort({ dispatchLeaseUntil: -1 })
      .lean();
    if (live) {
      // A batch is still running; come back when its lease ends.
      await enqueueFinish(
        deps,
        c,
        `lease:${live.dispatchLeaseUntil?.getTime() ?? 0}`,
        live.dispatchLeaseUntil,
      );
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
  if (msg.direction !== 'out' || !msg.billing) return 'ignored';
  const bill = msg.billing;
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
    bill.settlementState === 'none'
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
  } else if (
    (change.status === 'delivered' || change.status === 'read') &&
    change.billable === true &&
    bill.settlementState === 'released' &&
    bill.billable !== false
  ) {
    // 5f-B04 / BILL-016: billable delivery reported after the line was released (failure
    // corrected by the provider): charged once as a late settlement (`settle:{messageId}`).
    set['billing.settlementState'] = 'pending';
    set['billing.billable'] = true;
    if (change.pricingCategory)
      set['billing.providerCategory'] = change.pricingCategory.toLowerCase();
    lineAction = 'settle';
  } else if (next === 'failed' && bill.settlementState === 'none') {
    set['billing.settlementState'] = 'released';
    lineAction = 'release';
  } else if (next === 'failed' && bill.settlementState === 'settled' && msg.status !== 'failed') {
    // 6c-F2: Meta reports a failure for a message already charged (for example an admin charged
    // an uncertain send on evidence). Never reversed automatically: a case asks for review.
    await openCase(
      deps.billing,
      {
        kind: 'failed_after_charge',
        dedupKey: `failed_after_charge:${msg._id.toString()}`,
        organizationId: org,
        refs: { messageId: msg._id.toString() },
        openedBy: 'billing-settlement',
      },
      session,
    );
  }
  const updated = await deps.campaigns.Message.updateOne(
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
  if (updated.modifiedCount !== 1) throw new AppError('CONFLICT', 'Message changed concurrently');
  if (msg.origin.kind !== 'campaign' || !msg.origin.recipientId) {
    // Inbox and single sends (BILL-029): their own reservation, settled right away.
    await applySingleSendBilling(
      deps,
      session,
      ctx,
      org,
      msg._id,
      bill,
      lineAction,
      change.pricingCategory,
    );
    await deps.realtime?.(session, org, {
      kind: 'message.status',
      messageId: msg._id,
      conversationId: msg.conversationId,
    });
    return 'applied';
  }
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
    { _id: msg.origin.refId!, organizationId: org },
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

/** Settlement or release of a single-send line inside the status transaction (BILL-029). */
async function applySingleSendBilling(
  deps: CampaignDeps,
  session: ClientSession,
  ctx: RequestContext,
  org: Types.ObjectId,
  messageId: Types.ObjectId,
  bill: NonNullable<MessageDoc['billing']>,
  action: 'settle' | 'release' | null,
  providerCategory?: string,
) {
  if (!action) return;
  const reservation = bill.reservationId
    ? await deps.billing.billing.Reservation.findOne(
        { _id: bill.reservationId, organizationId: org },
        { line: 1 },
        { session },
      ).lean()
    : null;
  if (!reservation?.line || !bill.reservationId) {
    // 5g-B08: never settle silently without a line; an operator decides.
    await openCase(
      deps.billing,
      {
        kind: 'settle_without_line',
        dedupKey: `settle_without_line:${messageId.toString()}`,
        organizationId: org,
        refs: { messageId: messageId.toString() },
        openedBy: 'billing-settlement',
      },
      session,
    );
    return;
  }
  if (action === 'release') {
    await applyLineOutcomeInTxn(deps.billing, session, ctx, org, bill.reservationId, {
      kind: 'release',
      reason: 'not billable or failed',
    });
  } else if (reservation.line.status === 'released') {
    await lateSettleInTxn(
      deps.billing,
      session,
      ctx,
      org,
      bill.reservationId,
      messageId.toString(),
      providerCategory?.toLowerCase(),
    );
  } else {
    await applyLineOutcomeInTxn(deps.billing, session, ctx, org, bill.reservationId, {
      kind: 'settle',
      messageId: messageId.toString(),
      ...(providerCategory ? { providerCategory: providerCategory.toLowerCase() } : {}),
    });
  }
  await deps.campaigns.Message.updateOne(
    { _id: messageId, organizationId: org },
    { $set: { 'billing.settlementState': action === 'release' ? 'released' : 'settled' } },
    { session },
  );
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
        'origin.kind': 'campaign', // 5g-B08: single sends settle in their status transaction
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
              { _id: m.origin.recipientId!, organizationId: org },
              null,
              { session },
            ).lean();
            const c = await deps.campaigns.Campaign.findOne(
              { _id: m.origin.refId!, organizationId: org },
              { reservationId: 1 },
              { session },
            ).lean();
            if (!r || !c?.reservationId) {
              // 5f-B07: never settle silently without a ledger entry.
              await openCase(
                deps.billing,
                {
                  kind: 'settle_without_line',
                  dedupKey: `settle_without_line:${m._id.toString()}`,
                  organizationId: org,
                  refs: { messageId: m._id.toString() },
                  openedBy: 'billing-settlement',
                },
                session,
              );
              continue;
            }
            campaigns.add(c._id.toString());
            const k = c.reservationId.toString();
            byReservation.set(k, [
              ...(byReservation.get(k) ?? []),
              {
                recipient: r,
                kind: 'settle',
                messageId: m._id.toString(),
                ...(m.billing?.providerCategory
                  ? { providerCategory: m.billing?.providerCategory }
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
                  { _id: m.origin.recipientId!, organizationId: org },
                  null,
                  { session },
                ).lean();
                const c = await deps.campaigns.Campaign.findOne(
                  { _id: m.origin.refId!, organizationId: org },
                  { reservationId: 1 },
                  { session },
                ).lean();
                if (r && c?.reservationId)
                  await closeLinesInTxn(deps, session, ctx, org, c.reservationId, [
                    {
                      recipient: r,
                      kind: 'settle',
                      messageId: m._id.toString(),
                      // 5f-B07: BR-025 applies on this path too.
                      ...(m.billing?.providerCategory
                        ? { providerCategory: m.billing?.providerCategory }
                        : {}),
                    },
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
    // 5f-B06 / §4.3 step 1: in-flight batches finish first (none can start: the runner refuses
    // while re-pricing). Expired leases are recovered; live ones make the job come back later.
    await recoverLeases(deps, c, ctx);
    const live = await deps.campaigns.CampaignRecipient.findOne(
      {
        organizationId: c.organizationId,
        campaignId: c._id,
        launchAttemptId: c.committedAttemptId!,
        state: 'dispatching',
      },
      { dispatchLeaseUntil: 1 },
    )
      .sort({ dispatchLeaseUntil: -1 })
      .lean();
    if (live) {
      await enqueue(
        deps.outbox,
        null,
        {
          type: 'campaign.reprice',
          organizationId: c.organizationId,
          dedupKey: `campaign-reprice:${c._id.toString()}:${g + 1}:wait:${live.dispatchLeaseUntil?.getTime() ?? 0}`,
          payload: { organizationId: c.organizationId.toString(), campaignId: c._id.toString() },
          ...(live.dispatchLeaseUntil ? { availableAt: live.dispatchLeaseUntil } : {}),
        },
        deps.now(),
      );
      return;
    }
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
                state: 'pending', // 5f-B06: never a row a runner holds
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
  const out = { started: 0, missed: 0, cancelled: 0, released: 0, errors: 0 };
  // 5f-B09: one failing tenant or line never stops the run for everyone else.
  const safe = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      out.errors++;
      deps.log?.error({ label, err: (err as Error).name }, 'campaign maintenance step failed');
    }
  };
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
    const c_or_r = `start:${c._id.toString()}`;
    const ctx = sys('campaign-scheduler', c.organizationId, correlationId);
    await safe(`${c_or_r}`, () =>
      runWithContext(ctx, async () => {
        if (now.getTime() - c.schedule!.at.getTime() > LATENESS_WINDOW_MS) {
          await deps.campaigns.Campaign.updateOne(
            {
              _id: c._id,
              organizationId: c.organizationId,
              status: 'scheduled',
              version: c.version,
            },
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
      }),
    );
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
    const c_or_r = `pause-limit:${c._id.toString()}`;
    const ctx = sys('campaign-scheduler', c.organizationId, correlationId);
    await safe(`${c_or_r}`, () =>
      runWithContext(ctx, async () => {
        if (c.pausedAt!.getTime() <= now.getTime() - PAUSE_LIMIT_MS) {
          await moneyTxn(deps.billing, async (session) => {
            const res = await deps.campaigns.Campaign.updateOne(
              {
                _id: c._id,
                organizationId: c.organizationId,
                status: 'paused',
                version: c.version,
              },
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
                  dedupKey: `campaign-finish:${c._id.toString()}:auto`,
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
      }),
    );
  }
  // BILL-016 deadlines on campaign lines.
  const expired = await runWithContext(platform, () =>
    deps.campaigns.CampaignRecipient.find({
      'line.status': trusted({ $in: ['held', 'pending_reconciliation'] }) as unknown as 'held',
      'line.deadlineAt': trusted({ $lte: now }),
      'line.escalatedAt': trusted({ $exists: false }),
    })
      .setOptions({ crossTenant: 'line deadlines' })
      .limit(200)
      .lean(),
  );
  for (const r of expired) {
    const c_or_r = `deadline:${r._id.toString()}`;
    const ctx = sys('billing-deadlines', r.organizationId, correlationId);
    await safe(`${c_or_r}`, () =>
      runWithContext(ctx, async () => {
        const c = await deps.campaigns.Campaign.findOne(
          { _id: r.campaignId, organizationId: r.organizationId },
          { reservationId: 1 },
        ).lean();
        if (!c?.reservationId) return;
        let outcome: 'released' | 'escalated' | null = null;
        await moneyTxn(deps.billing, async (session) => {
          outcome = null;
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
          if (fresh.line.escalatedAt) return;
          const msg = fresh.messageId
            ? await deps.campaigns.Message.findOne(
                { _id: fresh.messageId, organizationId: r.organizationId },
                { status: 1, dispatch: 1, billing: 1 },
                { session },
              ).lean()
            : null;
          // 6c-F3: provider evidence already arrived (settlement queued): settlePending closes it.
          if (msg?.billing?.settlementState === 'pending') return;
          // 6c-F4 (D-070): a held line whose send may have reached Meta is uncertain, not expired.
          const attempted =
            !!msg &&
            (msg.status === 'unknown' || (msg.status === 'queued' && !!msg.dispatch?.attemptAt));
          if (fresh.line.status === 'held' && attempted) {
            await markPendingReconciliationInTxn(
              deps,
              session,
              r.organizationId,
              c.reservationId!,
              fresh,
              now,
            );
            if (msg.status === 'queued') {
              await deps.campaigns.Message.updateOne(
                { _id: msg._id, organizationId: r.organizationId, status: 'queued' },
                {
                  $set: { status: 'unknown' },
                  $push: { statusHistory: { status: 'unknown', at: now } },
                  $inc: { version: 1 },
                },
                { session },
              );
            }
          }
          if (fresh.line.status === 'pending_reconciliation' || attempted) {
            // CR-009 (D-070): an unknown outcome is never released because time passed. The
            // funds stay held; a platform admin decides (release, or charge on evidence).
            const u = await deps.campaigns.CampaignRecipient.updateOne(
              {
                _id: r._id,
                organizationId: r.organizationId,
                'line.status': 'pending_reconciliation',
                'line.escalatedAt': trusted({ $exists: false }),
              },
              { $set: { 'line.escalatedAt': now } },
              { session },
            );
            if (u.modifiedCount !== 1) return;
            await openCase(
              deps.billing,
              {
                kind: 'unknown_outcome_escalated',
                dedupKey: `line_escalated:${r._id.toString()}`,
                organizationId: r.organizationId,
                refs: {
                  recipientId: r._id.toString(),
                  campaignId: r.campaignId.toString(),
                  reservationId: c.reservationId!.toString(),
                  ...(fresh.messageId ? { messageId: fresh.messageId.toString() } : {}),
                },
                openedBy: 'billing-deadlines',
              },
              session,
            );
            await queueFundsNotice(
              deps.billing.outbox,
              session,
              {
                organizationId: r.organizationId,
                event: 'funds_investigation',
                subjectKey: `campaign:${r.campaignId.toString()}`,
                subject: 'campaign messages',
              },
              now,
            );
            outcome = 'escalated';
            return;
          }
          await closeLinesInTxn(deps, session, ctx, r.organizationId, c.reservationId!, [
            { recipient: fresh, kind: 'release' },
          ]);
          await openCase(
            deps.billing,
            {
              kind: 'delivery_wait_expired',
              dedupKey: `line_expired:${r._id.toString()}`,
              organizationId: r.organizationId,
              refs: { recipientId: r._id.toString(), campaignId: r.campaignId.toString() },
              openedBy: 'billing-deadlines',
            },
            session,
          );
          outcome = 'released';
        });
        if (outcome === 'released') {
          out.released++;
          await maybeFinanciallyClose(deps, r.organizationId, r.campaignId);
        }
      }),
    );
  }
  // Safety nets: pending settlements older than a minute and campaigns waiting to close.
  const pendingOrgs = await runWithContext(platform, () =>
    deps.campaigns.Message.distinct('organizationId', {
      'billing.settlementState': 'pending',
      updatedAt: trusted({ $lte: new Date(now.getTime() - 60_000) }),
    }).setOptions({ crossTenant: 'pending-settlement sweeper' }),
  );
  for (const org of pendingOrgs)
    await safe(`settle:${String(org)}`, () => settlePending(deps, org, correlationId));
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
    await safe(`close:${c._id.toString()}`, () =>
      runWithContext(sys('campaign-runner', c.organizationId, correlationId), () =>
        maybeFinanciallyClose(deps, c.organizationId, c._id),
      ),
    );
  }
  // 5f-B02: cancelled campaigns that still have unsent rows get their finisher again (e.g. rows a
  // runner returned after the cancel, or leases that expired after a crash).
  const unfinished = await runWithContext(platform, () =>
    deps.campaigns.Campaign.find(
      {
        status: 'cancelled',
        committedAttemptId: trusted({ $exists: true }),
      },
      { organizationId: 1, committedAttemptId: 1 },
    )
      .setOptions({ crossTenant: 'cancelled campaign finisher' })
      .limit(200)
      .lean(),
  );
  for (const c of unfinished) {
    await safe(`finish:${c._id.toString()}`, () =>
      runWithContext(sys('campaign-runner', c.organizationId, correlationId), async () => {
        const open = await deps.campaigns.CampaignRecipient.exists({
          organizationId: c.organizationId,
          campaignId: c._id,
          launchAttemptId: c.committedAttemptId!,
          state: trusted({ $in: ['pending', 'dispatching'] }) as unknown as 'pending',
        });
        if (open) await enqueueFinish(deps, c, `sweep:${Math.floor(now.getTime() / 60_000)}`);
      }),
    );
  }
  // 5f-B10: launch locks whose job died (or never ran) are cleared after 10 minutes.
  const stale = await runWithContext(platform, () =>
    deps.campaigns.Campaign.find({
      launchAttemptId: trusted({ $exists: true }) as unknown as Types.ObjectId,
      committedAttemptId: trusted({ $exists: false }) as unknown as Types.ObjectId,
      launchStartedAt: trusted({ $lte: new Date(now.getTime() - 10 * 60_000) }) as unknown as Date,
    })
      .setOptions({ crossTenant: 'stale launch locks' })
      .limit(100)
      .lean(),
  );
  for (const c of stale) {
    await safe(`stale-launch:${c._id.toString()}`, () =>
      runWithContext(sys('campaign-launch', c.organizationId, correlationId), () =>
        failLaunch(
          deps,
          c,
          c.launchAttemptId!,
          'LAUNCH_TIMEOUT',
          'The launch did not finish; launch again',
        ),
      ),
    );
  }
  await safe('recorrelate', () => recorrelateParked(deps, correlationId));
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
  // 5f-B08: "charged" is what the ledger charged for this campaign (incl. BR-025 differences
  // and late settlements), not a figure derived from reservation counters.
  const charged = await deps.billing.billing.LedgerEntry.aggregate<{ t: unknown }>([
    {
      $match: {
        organizationId: c.organizationId,
        type: 'SETTLE',
        'ref.kind': 'campaign',
        'ref.id': c._id.toString(),
      },
    },
    { $group: { _id: null, t: { $sum: '$amountPaise' } } },
  ]);
  const settled = charged[0] ? -big(charged[0].t) : 0n;
  const queuedRecipients = count((x) => x._id.state === 'pending' || x._id.state === 'dispatching');
  return {
    snapshot: recipients.reduce((s, x) => s + x.n, 0),
    states: {
      excluded: count((x) => x._id.state === 'excluded'),
      // 5f-B08: a queued message belongs to a pending/dispatching recipient (counted once).
      queued: queuedRecipients,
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

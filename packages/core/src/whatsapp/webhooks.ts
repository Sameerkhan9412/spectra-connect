import { isDuplicateKeyError, trusted, withTxn } from '@spectra/database';
import {
  mockTemplateReviewPayload,
  parseMetaWebhook,
  payloadDedupKey,
  signMetaBody,
  verifyMetaSignature,
  type NormalizedEvent,
} from '@spectra/whatsapp';
import { randomUUID } from 'node:crypto';
import { Types, type ClientSession } from 'mongoose';
import { recordAudit } from '../audit';
import { applyInboundConsentSignal, type InboundConsentSignal } from '../contacts/inbound';
import { phoneHash } from '../contacts/phone';
import { runWithContext, systemTenantContext } from '../context';
import { enqueue, PermanentJobError } from '../jobs/outbox';
import type { WhatsAppDeps } from './service';

/**
 * Webhook ingress and processing (WA-006/007/008, SEC-011, LLD §10).
 *
 * Ingress (request path): verify the signature on the raw bytes → persist the encrypted payload
 * once (dedup on the payload hash) and enqueue processing in the same transaction → 200.
 * Nothing is parsed or trusted before the signature check.
 *
 * Processing (worker): parse, resolve each change's tenant **only** from stored mappings
 * (number → organization, WABA → organization), never from payload claims; unmapped changes are
 * quarantined (WA-008). Each effect is guarded by a per-change dedup key written in the same
 * transaction as the effect, so replays and re-batched deliveries have no duplicate effects.
 *
 * Effects in 5d: template review status and category changes (TPL-003/008), number events
 * (WA-009), opt-out/opt-in keywords and marketing preferences (CRM-009). Storing inbound
 * messages (inbox, 5g) and outbound statuses (campaigns, 5f) is not built yet; those changes are
 * counted as `deferred` and stay in the stored payload (30 days).
 */

export const META_MAX_BODY_BYTES = 4 * 1024 * 1024; // Meta payloads reach 3 MB (M13) + margin

export type IngestResult =
  | { status: 'accepted'; eventId: string }
  | { status: 'duplicate' }
  | { status: 'rejected'; reason: 'signature' | 'too_large' };

export async function ingestMetaWebhook(
  deps: WhatsAppDeps,
  rawBody: Buffer,
  signatureHeader: string | null | undefined,
): Promise<IngestResult> {
  if (rawBody.length > META_MAX_BODY_BYTES) return { status: 'rejected', reason: 'too_large' };
  if (!verifyMetaSignature(rawBody, signatureHeader, deps.metaAppSecret)) {
    return { status: 'rejected', reason: 'signature' };
  }
  const now = deps.now();
  const eventId = new Types.ObjectId();
  try {
    await withTxn(deps.conn, async (session) => {
      await deps.wa.WebhookEvent.create(
        [
          {
            _id: eventId,
            source: 'meta',
            dedupKey: payloadDedupKey(rawBody),
            payloadEnc: deps.box.encrypt(rawBody),
            status: 'received',
            receivedAt: now,
            attempts: 0,
          },
        ],
        { session },
      );
      await enqueue(
        deps.outbox,
        session,
        {
          type: 'webhook.process',
          dedupKey: `webhook:${eventId.toString()}`,
          payload: { eventId: eventId.toString() },
        },
        now,
      );
    });
  } catch (err) {
    if (isDuplicateKeyError(err)) return { status: 'duplicate' };
    throw err;
  }
  return { status: 'accepted', eventId: eventId.toString() };
}

type Outcome = 'applied' | 'duplicate' | 'quarantined' | 'deferred' | 'ignored' | 'unmatched';

const LIVE = () => trusted({ $in: ['connected', 'restricted'] }) as unknown as 'connected';

/** Processes one stored webhook event (idempotent; safe to run again). */
export async function processWebhookEvent(deps: WhatsAppDeps, eventId: string): Promise<void> {
  if (!Types.ObjectId.isValid(eventId)) throw new PermanentJobError('bad event id');
  const ev = await deps.wa.WebhookEvent.findById(eventId).lean();
  if (!ev) throw new PermanentJobError('webhook event not found');
  if (ev.status === 'processed' || ev.status === 'quarantined') return;
  await deps.wa.WebhookEvent.updateOne({ _id: ev._id }, { $inc: { attempts: 1 } });

  const changes = parseMetaWebhook(deps.box.decrypt(ev.payloadEnc));
  // DATA_MODEL §3.8 / PRIV-006: keyed hashes of the people in this payload, so erasure can
  // find and redact it (5d review 5d-03).
  const contactRefs = [
    ...new Set(
      changes
        .flatMap((c) => [
          'from' in c && c.from
            ? phoneHash(deps.contacts.tokenKey, `+${c.from.replace(/\D/g, '')}`)
            : null,
          // 5g-S01: BSUID-only senders can be erased too.
          'bsuid' in c && c.bsuid ? phoneHash(deps.contacts.tokenKey, `bsuid:${c.bsuid}`) : null,
        ])
        .filter((h): h is string => h !== null),
    ),
  ];
  const correlationId = `webhook:${eventId}`;
  const outcome: Record<string, number> = {};
  const orgs = new Set<string>();
  let quarantined = 0;
  // 5g-S02: one failing change never blocks the others. Applied changes are deduplicated by their
  // per-change claims, so the retry (the error is rethrown below) re-runs only what failed.
  let firstError: unknown = null;
  for (const change of changes) {
    let processed: Awaited<ReturnType<typeof processChange>>;
    try {
      processed = await processChange(deps, change, correlationId);
    } catch (err) {
      firstError ??= err;
      outcome.failed = (outcome.failed ?? 0) + 1;
      deps.log?.warn({ kind: change.kind, eventId }, 'webhook change failed; will retry');
      continue;
    }
    const { result, organizationId } = processed;
    outcome[result] = (outcome[result] ?? 0) + 1;
    if (organizationId) orgs.add(organizationId.toString());
    if (result === 'quarantined') {
      quarantined++;
      deps.log?.warn(
        { kind: change.kind, eventId },
        'webhook change for an unmapped number or account (quarantined)',
      );
    }
  }
  if (firstError) {
    await deps.wa.WebhookEvent.updateOne({ _id: ev._id }, { $set: { outcome, contactRefs } });
    throw firstError instanceof Error ? firstError : new Error('webhook change failed');
  }
  const allQuarantined = changes.length > 0 && quarantined === changes.length;
  await deps.wa.WebhookEvent.updateOne(
    { _id: ev._id },
    {
      $set: {
        status: allQuarantined ? 'quarantined' : 'processed',
        outcome,
        organizationIds: [...orgs].map((o) => new Types.ObjectId(o)),
        contactRefs,
        processedAt: deps.now(),
        ...(allQuarantined
          ? { quarantineReason: 'no active mapping for the number or account' }
          : {}),
      },
    },
  );
}

/** WA-008: tenant from stored mappings only (active mappings; AR-16 for statuses). */
async function resolveOrg(deps: WhatsAppDeps, change: NormalizedEvent, correlationId: string) {
  return runWithContext(
    { actor: { kind: 'system', job: 'webhook-processor' }, correlationId },
    async () => {
      if ('phoneNumberId' in change) {
        const num = await deps.wa.WhatsAppNumber.findOne({
          provider: deps.providerName,
          phoneNumberId: change.phoneNumberId,
          status: LIVE(),
        })
          .setOptions({ crossTenant: 'webhook tenant resolution (number mapping)' })
          .lean();
        if (!num) return null;
        // 5d-06 (WA-008): a payload naming a different WABA than the mapped number's is a
        // mismatch and is quarantined, not processed.
        if ('wabaId' in change && change.wabaId) {
          const acc = await deps.wa.WhatsAppAccount.findOne(
            { _id: num.accountId, organizationId: num.organizationId },
            { wabaId: 1 },
          )
            .setOptions({ crossTenant: 'webhook tenant resolution (WABA consistency)' })
            .lean();
          if (!acc || acc.wabaId !== change.wabaId) return null;
        }
        return { organizationId: num.organizationId, accountId: num.accountId, numberId: num._id };
      }
      if ('wabaId' in change && change.wabaId) {
        const acc = await deps.wa.WhatsAppAccount.findOne({
          provider: deps.providerName,
          wabaId: change.wabaId,
          status: 'active',
        })
          .setOptions({ crossTenant: 'webhook tenant resolution (account mapping)' })
          .lean();
        return acc
          ? { organizationId: acc.organizationId, accountId: acc._id, numberId: undefined }
          : null;
      }
      return null;
    },
  );
}

async function processChange(
  deps: WhatsAppDeps,
  change: NormalizedEvent,
  correlationId: string,
): Promise<{ result: Outcome; organizationId?: Types.ObjectId }> {
  if (change.kind === 'unknown') return { result: 'ignored' };
  if (change.kind === 'message_status' && !deps.hooks?.messageStatus) return { result: 'deferred' };
  const mapping = await resolveOrg(deps, change, correlationId);
  if (!mapping) return { result: 'quarantined' };
  let storageError: unknown = null;
  const { organizationId } = mapping;
  // 5d-05: effects run as webhook-effects, which is not on the cross-tenant allow-list.
  const ctx = systemTenantContext('webhook-effects', organizationId, correlationId);
  // 5g-S02: message storage commits in its own transaction, so a storage failure can never
  // take the customer's STOP (applied in the effect transaction below) down with it.
  let stored: Outcome | null = null;
  if (change.kind === 'inbound_message' && deps.hooks?.inboundMessage && mapping.numberId) {
    const hook = deps.hooks.inboundMessage;
    const numberId = mapping.numberId;
    try {
      stored = await runWithContext(ctx, () =>
        withTxn(
          deps.conn,
          async (session): Promise<Outcome> => {
            try {
              await deps.wa.WebhookDedup.create(
                [
                  {
                    key: `${organizationId.toString()}:message:${change.dedupKey}`,
                    at: deps.now(),
                  },
                ],
                { session },
              );
            } catch (err) {
              if (isDuplicateKeyError(err)) return 'duplicate';
              throw err;
            }
            return hook(session, ctx, { organizationId, numberId }, change);
          },
          { maxAttempts: 25, baseBackoffMs: 10, maxBackoffMs: 250 },
        ),
      );
    } catch (err) {
      deps.log?.warn(
        { kind: change.kind },
        'inbound message storage failed; consent still applied',
      );
      stored = null;
      // Applied below as a consent signal; the error is surfaced after the effect commits.
      storageError = err;
    }
  }
  const result = await runWithContext(ctx, () =>
    withTxn(
      deps.conn,
      async (session): Promise<Outcome> => {
        // Per-change dedup in the same transaction as the effect (WA-007).
        const claim = async (effect: string) => {
          try {
            await deps.wa.WebhookDedup.create(
              // 5d-04: scoped by organization so one tenant's change never suppresses another's.
              [
                {
                  key: `${organizationId.toString()}:${effect}:${change.dedupKey}`,
                  at: deps.now(),
                },
              ],
              { session },
            );
            return true;
          } catch (err) {
            if (isDuplicateKeyError(err)) return false;
            throw err;
          }
        };
        switch (change.kind) {
          case 'message_status': {
            // MSG-002/003, BILL-014 (5f): message status and billing, inside this transaction.
            if (!mapping.numberId) return 'quarantined';
            if (!(await claim('status'))) return 'duplicate';
            const r = await deps.hooks!.messageStatus!(
              session,
              ctx,
              {
                organizationId,
                numberId: mapping.numberId,
              },
              change,
            );
            return r === 'parked' ? 'deferred' : r;
          }
          case 'template_status':
          case 'template_category':
            if (!(await claim('template'))) return 'duplicate';
            return applyTemplateChange(deps, session, organizationId, mapping.accountId, change);
          case 'number_update':
            if (!(await claim('number'))) return 'duplicate';
            return applyNumberUpdate(deps, session, organizationId, mapping.accountId, change);
          case 'inbound_message': {
            // Message storage ran in its own transaction above (MSG-006, CRM-016).
            const signal = await keywordSignal(deps, organizationId, change.text);
            // 5g-S03: a sender known only by BSUID is resolved to the contact's phone, if any.
            let from = change.from;
            if (signal && !from && change.bsuid) {
              const c = await deps.contacts.contacts.Contact.findOne(
                { organizationId, bsuid: change.bsuid },
                { phoneE164: 1 },
                { session },
              ).lean();
              from = c?.phoneE164?.replace(/\D/g, '');
            }
            if (!signal || !from) return stored ?? 'deferred';
            if (!(await claim('consent'))) return stored ?? 'duplicate';
            const r = await applyInboundConsentSignal(deps.contacts, session, {
              organizationId,
              phoneE164: `+${from.replace(/\D/g, '')}`,
              signal,
              at: change.timestamp,
              evidence: `WhatsApp message "${(change.text ?? '').trim().slice(0, 20)}" (${change.providerMessageId})`,
            });
            return r === 'stale' || r === 'blocked' ? 'ignored' : 'applied';
          }
          case 'user_preference': {
            if (change.category !== 'marketing_messages' && change.category !== 'marketing')
              return 'ignored';
            if (!change.from) return 'deferred'; // BSUID-only identities: CRM-016 (5g)
            if (!(await claim('consent'))) return 'duplicate';
            const r = await applyInboundConsentSignal(deps.contacts, session, {
              organizationId,
              phoneE164: `+${change.from.replace(/\D/g, '')}`,
              signal: change.value === 'stop' ? 'pref_stop' : 'pref_resume',
              at: change.timestamp,
              evidence: `WhatsApp marketing preference: ${change.value}`,
            });
            return r === 'applied' ? 'applied' : r === 'no_contact' ? 'unmatched' : 'ignored';
          }
        }
        // 5f-B09: status effects post to the wallet; retry write conflicts like money transactions.
      },
      { maxAttempts: 25, baseBackoffMs: 10, maxBackoffMs: 250 },
    ),
  );
  // The consent effect committed; a storage failure is retried (deduplicated by its claim).
  if (storageError) {
    throw storageError instanceof Error ? storageError : new Error('message storage failed');
  }
  return { result, organizationId };
}

/** CRM-009: whole-message, case-insensitive match against the organization's keyword lists. */
async function keywordSignal(
  deps: WhatsAppDeps,
  organizationId: Types.ObjectId,
  text: string | undefined,
): Promise<InboundConsentSignal | null> {
  const word = text?.trim().toUpperCase();
  if (!word || word.length > 30) return null;
  const org = await deps.core.Organization.findById(organizationId, { settings: 1 }).lean();
  const has = (list: string[] | undefined) =>
    (list ?? []).some((k) => k.trim().toUpperCase() === word);
  if (has(org?.settings.optOutKeywords)) return 'keyword_stop';
  if (has(org?.settings.optInKeywords)) return 'keyword_start';
  return null;
}

async function applyTemplateChange(
  deps: WhatsAppDeps,
  session: ClientSession,
  organizationId: Types.ObjectId,
  accountId: Types.ObjectId,
  change: Extract<NormalizedEvent, { kind: 'template_status' | 'template_category' }>,
): Promise<Outcome> {
  const filter = { organizationId, accountId, providerTemplateId: change.providerTemplateId };
  const now = deps.now();
  let res;
  if (change.kind === 'template_status') {
    res = await deps.wa.Template.findOneAndUpdate(
      filter,
      {
        $set: {
          status: change.status,
          ...(change.reason ? { rejectionReason: change.reason.slice(0, 500) } : {}),
        },
        ...(change.reason ? {} : { $unset: { rejectionReason: '' } }),
        $inc: { version: 1 },
      },
      { session },
    ).lean();
  } else {
    // TPL-008: record the provider's category and pause campaigns that use the template
    // (re-pricing runs on resume).
    res = await deps.wa.Template.findOneAndUpdate(
      filter,
      {
        $set: { providerCategory: change.newCategory, categoryChangedAt: now },
        $inc: { version: 1 },
      },
      { session },
    ).lean();
    if (res && deps.hooks?.templateCategoryChanged) {
      await deps.hooks.templateCategoryChanged(session, organizationId, res._id);
    }
  }
  if (!res) return 'unmatched';
  await recordAudit(
    deps.core,
    systemTenantContext('webhook-effects', organizationId, `webhook:${change.dedupKey}`),
    {
      action:
        change.kind === 'template_status' ? 'template.status_changed' : 'template.category_changed',
      target: { kind: 'template', id: res._id.toString() },
      diff:
        change.kind === 'template_status'
          ? { from: res.status, to: change.status }
          : { from: res.providerCategory ?? res.category, to: change.newCategory },
    },
    session,
    now,
  );
  return 'applied';
}

async function applyNumberUpdate(
  deps: WhatsAppDeps,
  session: ClientSession,
  organizationId: Types.ObjectId,
  accountId: Types.ObjectId,
  change: Extract<NormalizedEvent, { kind: 'number_update' }>,
): Promise<Outcome> {
  // Restriction events [VERIFY full event enum, M11]: anything naming a restriction or
  // disablement restricts sending until health is refreshed (WA-009, BR-011).
  const restricted = /RESTRICT|DISABLE|BAN/i.test(change.event);
  const res = await deps.wa.WhatsAppNumber.updateMany(
    { organizationId, accountId, status: LIVE() },
    {
      $set: {
        lastProviderEvent: change.event.slice(0, 60),
        healthSyncedAt: deps.now(),
        ...(change.messagingLimit ? { portfolioMessagingLimit: change.messagingLimit } : {}),
        ...(restricted ? { status: 'restricted' } : {}),
      },
      $inc: { version: 1 },
    },
    { session },
  );
  return res.matchedCount ? 'applied' : 'unmatched';
}

/**
 * Mock provider only: delivers its template review result as a signed Meta-format webhook
 * through the normal ingress, so the mock exercises verification, dedup and processing.
 */
export async function deliverMockTemplateReview(
  deps: WhatsAppDeps,
  payload: Record<string, unknown>,
): Promise<IngestResult> {
  if (deps.providerName !== 'mock')
    throw new PermanentJobError('mock deliveries need the mock provider');
  const str = (k: string) => {
    const v = payload[k];
    if (typeof v !== 'string') throw new PermanentJobError(`bad payload: ${k}`);
    return v;
  };
  const body = Buffer.from(
    JSON.stringify({
      ...mockTemplateReviewPayload({
        wabaId: str('wabaId'),
        providerTemplateId: str('providerTemplateId'),
        name: str('name'),
        language: str('language'),
        time: deps.now().getTime(), // a resubmitted template's new result is a new change
      }),
      delivery: randomUUID(),
    }),
  );
  return ingestMetaWebhook(deps, body, signMetaBody(body, deps.metaAppSecret));
}

import { trusted } from '@spectra/database';
import type { ClientSession, Types } from 'mongoose';
import { recordAudit } from '../audit';
import { currentContext } from '../context';
import { CONSENT_SCOPES, type ConsentScope } from './models';
import { phoneHash } from './phone';
import type { ContactsDeps } from './service';

/**
 * Consent signals that arrive from the customer through WhatsApp (CRM-009, BR-007, D-033):
 *
 * | Signal | Effect |
 * |---|---|
 * | opt-out keyword (STOP, UNSUBSCRIBE; org-configurable) | all scopes opted out + hashed suppression, even for unknown numbers |
 * | opt-in keyword (START) | new consent record for marketing and utility, suppression lifted [CONFIRM WITH CLIENT: scopes restored] |
 * | provider marketing preference `stop` (M7) | marketing opted out |
 * | provider marketing preference `resume` | recorded as evidence only, no re-opt-in (D-033) |
 *
 * Runs inside the webhook processor's transaction and tenant context (system actor); the
 * customer is the actor of record (`actorId: 'customer'`).
 */
export type InboundConsentSignal = 'keyword_stop' | 'keyword_start' | 'pref_stop' | 'pref_resume';

const START_SCOPES: ConsentScope[] = ['marketing', 'utility'];
/** Provider retry window (PROVIDER_FACTS M13: up to 7 days) [VERIFY]. Webhook dedup keys live 30 days. */
export const MAX_SIGNAL_AGE_MS = 7 * 24 * 3600 * 1000;

export async function applyInboundConsentSignal(
  deps: ContactsDeps,
  session: ClientSession,
  args: {
    organizationId: Types.ObjectId;
    phoneE164: string;
    signal: InboundConsentSignal;
    at: Date;
    evidence: string;
  },
): Promise<'applied' | 'no_contact' | 'stale' | 'blocked'> {
  const ctx = currentContext();
  const { organizationId: org, signal } = args;
  const hash = phoneHash(deps.tokenKey, args.phoneE164);
  const now = deps.now();
  const contact = await deps.contacts.Contact.findOne(
    {
      organizationId: org,
      phoneE164: args.phoneE164,
      erasedAt: trusted({ $exists: false }),
    },
    { _id: 1, consent: 1 },
    { session },
  ).lean();

  const records = (scopes: readonly ConsentScope[], status: 'opted_in' | 'opted_out') =>
    contact
      ? deps.contacts.ConsentRecord.create(
          scopes.map((scope) => ({
            organizationId: org,
            contactId: contact._id,
            phoneHash: hash,
            scope,
            status,
            source: 'inbound' as const,
            evidenceNote: args.evidence,
            actorId: 'customer',
            at: args.at,
            recordedAt: now,
          })),
          { session, ordered: true },
        )
      : Promise.resolve();
  const setSummary = (scopes: readonly ConsentScope[], status: 'opted_in' | 'opted_out') =>
    contact
      ? deps.contacts.Contact.updateOne(
          { _id: contact._id, organizationId: org },
          {
            $set: Object.fromEntries(scopes.map((s) => [`consent.${s}`, status])),
            $inc: { version: 1 },
          },
          { session },
        )
      : Promise.resolve();
  const audit = (action: string) =>
    recordAudit(
      deps.core,
      ctx!,
      {
        action,
        target: contact
          ? { kind: 'contact', id: contact._id.toString() }
          : { kind: 'phone_hash', id: hash.slice(0, 16) },
        diff: { signal },
      },
      session,
      now,
    );

  // 5d review 5d-01: Meta retries for up to 7 days (M13) and signs no timestamp, so an older
  // signal can arrive after a newer one, and a captured payload could be replayed. Ignore
  // signals older than the retry window, or older than the latest consent fact we hold.
  if (now.getTime() - args.at.getTime() > MAX_SIGNAL_AGE_MS) return 'stale';
  const [latestRecord, existingSuppression] = await Promise.all([
    deps.contacts.ConsentRecord.findOne(
      { organizationId: org, phoneHash: hash },
      { at: 1 },
      { session },
    )
      .sort({ at: -1 })
      .lean(),
    deps.contacts.Suppression.findOne(
      { organizationId: org, phoneHash: hash },
      { at: 1, reason: 1 },
      { session },
    ).lean(),
  ]);
  const latest = Math.max(latestRecord?.at.getTime() ?? 0, existingSuppression?.at.getTime() ?? 0);
  if (args.at.getTime() < latest) return 'stale';

  switch (signal) {
    case 'keyword_stop':
      await records(CONSENT_SCOPES, 'opted_out');
      await setSummary(CONSENT_SCOPES, 'opted_out');
      // Suppress even unknown numbers so a later import or campaign cannot reach them (CRM-010).
      await deps.contacts.Suppression.updateOne(
        { organizationId: org, phoneHash: hash },
        { $setOnInsert: { reason: 'opt_out_keyword', actorId: 'customer', at: args.at } },
        { upsert: true, session },
      );
      await audit('contact.opted_out');
      return contact ? 'applied' : 'no_contact';
    case 'keyword_start':
      // 5d-02: START only undoes a keyword opt-out. Suppressions from erasure or recorded by staff
      // stay until an owner/admin records new consent [CONFIRM WITH CLIENT for staff opt-outs].
      if (existingSuppression && existingSuppression.reason !== 'opt_out_keyword') {
        await audit('contact.reopt_in_blocked');
        return 'blocked';
      }
      await deps.contacts.Suppression.deleteOne(
        { organizationId: org, phoneHash: hash },
        { session },
      );
      await records(START_SCOPES, 'opted_in');
      await setSummary(START_SCOPES, 'opted_in');
      await audit('contact.consent_recorded');
      return contact ? 'applied' : 'no_contact';
    case 'pref_stop':
      if (!contact) return 'no_contact';
      await records(['marketing'], 'opted_out');
      await setSummary(['marketing'], 'opted_out');
      await audit('contact.marketing_preference_stop');
      return 'applied';
    case 'pref_resume':
      if (!contact) return 'no_contact';
      await audit('contact.marketing_preference_resume'); // evidence only (D-033)
      return 'applied';
  }
}

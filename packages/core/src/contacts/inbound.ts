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
): Promise<'applied' | 'no_contact'> {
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

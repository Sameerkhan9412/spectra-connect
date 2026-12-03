import { trusted } from '@spectra/database';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { Types } from 'mongoose';
import type { ContactDoc } from '../contacts/models';
import { compileSegment } from '../contacts/service';
import type { CampaignDeps } from './deps';
import type { AudienceSpec, ExclusionReason, VariableMapping } from './models';

/**
 * Audience evaluation and send eligibility (CAM-002/005/012/015, BR-028 §4.1, CRM-011).
 * The same rules run for the estimate, at launch (snapshot) and again before each send
 * (fresh reads, MSG-008).
 */

export const MAX_AUDIENCE = 100_000;
const AUDIENCE_PROJECTION = {
  phoneE164: 1,
  phoneHash: 1,
  name: 1,
  email: 1,
  customFields: 1,
  consent: 1,
  erasedAt: 1,
} as const;

/** Template category → consent scope (CRM-008). */
export function consentScope(category: string): 'marketing' | 'utility' | 'authentication' {
  return category === 'utility'
    ? 'utility'
    : category === 'authentication'
      ? 'authentication'
      : 'marketing';
}

/** Pricing market from the E.164 country (BILLING_DESIGN §3.3; Meta market definitions [VERIFY]). */
export function marketOf(phoneE164: string): string {
  return parsePhoneNumberFromString(phoneE164)?.country ?? 'OTHER';
}

/** Count of positional variables {{1}}…{{n}} in a template body. */
export function variableCount(body: string): number {
  let max = 0;
  for (const m of body.matchAll(/\{\{(\d{1,2})\}\}/g)) max = Math.max(max, Number(m[1]));
  return max;
}

/** CAM-015: resolves the variables for one contact; null when one is missing without fallback. */
export function resolveVariables(
  contact: Pick<ContactDoc, 'name' | 'email' | 'phoneE164' | 'customFields'>,
  mapping: readonly VariableMapping[],
  count: number,
): string[] | null {
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const m = mapping[i];
    let v: string | undefined;
    if (m) {
      if (m.source === 'static') v = m.value;
      else if (m.source === 'name') v = contact.name;
      else if (m.source === 'email') v = contact.email;
      else if (m.source === 'phone') v = contact.phoneE164;
      else if (m.source === 'custom' && m.key) {
        // 5f-S09: own properties only (never prototype members such as `constructor`).
        const fields = contact.customFields ?? {};
        const raw = Object.hasOwn(fields, m.key) ? fields[m.key] : undefined;
        v = raw === null || raw === undefined ? undefined : String(raw);
      }
      if (!v?.trim()) v = m.fallback;
    }
    if (!v?.trim()) return null;
    out.push(v.trim().slice(0, 1024));
  }
  return out;
}

/** BR-028 + CRM-011 for one contact (fresh data). */
export function exclusionFor(
  contact: Pick<ContactDoc, 'erasedAt' | 'phoneE164' | 'consent'>,
  suppressed: boolean,
  category: string,
): ExclusionReason | null {
  if (contact.erasedAt) return 'erased';
  if (!contact.phoneE164 || !parsePhoneNumberFromString(contact.phoneE164)?.isValid()) {
    return 'invalid_number';
  }
  if (suppressed) return 'suppressed';
  const state = contact.consent?.[consentScope(category)];
  if (state === 'opted_out') return 'opted_out';
  if (state !== 'opted_in') return 'no_consent';
  return null;
}

const ids = (xs: readonly string[]) =>
  xs.filter((x) => Types.ObjectId.isValid(x)).map((x) => new Types.ObjectId(x));

/**
 * Contacts selected by the audience (union of groups, tags, segments, chosen contacts), each at
 * most once (CAM-012). `selections` counts every selection, so duplicates can be reported.
 */
export async function resolveAudience(
  deps: CampaignDeps,
  organizationId: Types.ObjectId,
  audience: AudienceSpec,
): Promise<{ contacts: ContactDoc[]; selections: number }> {
  const C = deps.contacts.contacts.Contact;
  const queries: Record<string, unknown>[] = [];
  if (audience.groupIds.length)
    queries.push({ organizationId, groupIds: trusted({ $in: ids(audience.groupIds) }) });
  if (audience.tags.length) queries.push({ organizationId, tags: trusted({ $in: audience.tags }) });
  if (audience.contactIds.length)
    queries.push({ organizationId, _id: trusted({ $in: ids(audience.contactIds) }) });
  for (const segId of ids(audience.segmentIds)) {
    const seg = await deps.contacts.contacts.Segment.findOne({ _id: segId, organizationId }).lean();
    if (seg) queries.push(compileSegment(organizationId, seg.filter));
  }
  const byId = new Map<string, ContactDoc>();
  let selections = 0;
  for (const q of queries) {
    // 5f-S03: only the fields eligibility and variables need.
    const found = await C.find(q, AUDIENCE_PROJECTION)
      .limit(MAX_AUDIENCE + 1)
      .lean();
    selections += found.length;
    for (const c of found) byId.set(c._id.toString(), c as unknown as ContactDoc);
    if (byId.size > MAX_AUDIENCE) break;
  }
  return { contacts: [...byId.values()].slice(0, MAX_AUDIENCE), selections };
}

/** Suppressed phone hashes among the given contacts (one query). */
export async function suppressedHashes(
  deps: CampaignDeps,
  organizationId: Types.ObjectId,
  contacts: readonly Pick<ContactDoc, 'phoneHash'>[],
): Promise<Set<string>> {
  const hashes = contacts.map((c) => c.phoneHash).filter((h): h is string => !!h);
  if (!hashes.length) return new Set();
  const rows = await deps.contacts.contacts.Suppression.find(
    { organizationId, phoneHash: trusted({ $in: hashes }) },
    { phoneHash: 1 },
  ).lean();
  return new Set(rows.map((r) => r.phoneHash));
}

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { NormalizedEvent, TemplateCategory, TemplateStatus } from './types';

/**
 * Meta WhatsApp webhook security and parsing (WA-006, SEC-011, LLD §10).
 *
 * Verified 02-12-2026 (PROVIDER_FACTS M12): `X-Hub-Signature-256: sha256=<hex>` is
 * HMAC-SHA256 of the raw body with the app secret; the GET handshake uses `hub.mode`,
 * `hub.challenge` and `hub.verify_token`.
 *
 * The change payload field names below follow Meta's webhook reference [VERIFY field-level
 * shapes against current docs before live use]. Unrecognised changes become `unknown`
 * events and are kept, never dropped silently.
 */

/** Verifies `X-Hub-Signature-256` on the exact raw bytes, in constant time. */
export function verifyMetaSignature(
  rawBody: Buffer,
  signatureHeader: string | null | undefined,
  appSecret: string,
): boolean {
  if (!signatureHeader || !appSecret) return false;
  const m = /^sha256=([0-9a-f]{64})$/i.exec(signatureHeader.trim());
  if (!m) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  const given = Buffer.from(m[1]!, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Signs a body the way Meta does (used by the mock provider and tests). */
export function signMetaBody(rawBody: Buffer, appSecret: string): string {
  return `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
}

/** GET verification handshake: returns the challenge to echo, or null (→ 403). */
export function verifyMetaChallenge(params: URLSearchParams, verifyToken: string): string | null {
  const mode = params.get('hub.mode');
  const token = params.get('hub.verify_token') ?? '';
  const challenge = params.get('hub.challenge');
  if (mode !== 'subscribe' || !challenge || !verifyToken) return null;
  const a = Buffer.from(token);
  const b = Buffer.from(verifyToken);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  // Echo only a plain token, never markup.
  return /^[A-Za-z0-9._-]{1,200}$/.test(challenge) ? challenge : null;
}

/** Stable dedup key for a whole verified payload (Meta has no envelope event ID). */
export function payloadDedupKey(rawBody: Buffer): string {
  return `meta:payload:${createHash('sha256').update(rawBody).digest('hex')}`;
}

const envelope = z.object({
  object: z.string(),
  entry: z
    .array(
      z.object({
        id: z.string().optional(),
        time: z.number().optional(),
        changes: z.array(z.object({ field: z.string(), value: z.unknown() })).max(1000),
      }),
    )
    .max(1000),
});

const metadata = z.object({
  phone_number_id: z.string(),
  display_phone_number: z.string().optional(),
});
const messagesValue = z.object({
  metadata,
  contacts: z
    .array(
      z.object({
        wa_id: z.string().optional(),
        user_id: z.string().optional(),
        profile: z.object({ name: z.string().optional() }).optional(),
      }),
    )
    .optional(),
  messages: z
    .array(
      z.object({
        id: z.string(),
        from: z.string().optional(),
        from_user_id: z.string().optional(),
        timestamp: z.string(),
        type: z.string(),
        text: z.object({ body: z.string() }).optional(),
        // MSG-006 [VERIFY field-level shapes]: summaries for non-text types.
        button: z.object({ text: z.string().optional() }).optional(),
        interactive: z
          .object({
            button_reply: z.object({ title: z.string().optional() }).optional(),
            list_reply: z.object({ title: z.string().optional() }).optional(),
          })
          .optional(),
        reaction: z
          .object({ emoji: z.string().optional(), message_id: z.string().optional() })
          .optional(),
        location: z
          .object({
            latitude: z.number().optional(),
            longitude: z.number().optional(),
            name: z.string().optional(),
          })
          .optional(),
        image: z
          .object({
            caption: z.string().optional(),
            id: z.string().optional(),
            mime_type: z.string().max(100).optional(),
          })
          .optional(),
        video: z
          .object({
            caption: z.string().optional(),
            id: z.string().optional(),
            mime_type: z.string().max(100).optional(),
          })
          .optional(),
        document: z
          .object({
            caption: z.string().optional(),
            id: z.string().optional(),
            filename: z.string().optional(),
            mime_type: z.string().max(100).optional(),
          })
          .optional(),
        audio: z
          .object({ id: z.string().optional(), mime_type: z.string().max(100).optional() })
          .optional(),
        sticker: z
          .object({ id: z.string().optional(), mime_type: z.string().max(100).optional() })
          .optional(),
      }),
    )
    .optional(),
  statuses: z
    .array(
      z.object({
        id: z.string(),
        status: z.string(),
        timestamp: z.string(),
        biz_opaque_callback_data: z.string().optional(),
        pricing: z
          .object({ billable: z.boolean().optional(), category: z.string().optional() })
          .optional(),
        errors: z.array(z.object({ code: z.union([z.number(), z.string()]) })).optional(),
      }),
    )
    .optional(),
});

const templateStatusValue = z.object({
  event: z.string(),
  message_template_id: z.union([z.string(), z.number()]),
  message_template_name: z.string().optional(),
  message_template_language: z.string().optional(),
  reason: z.string().nullable().optional(),
});

const templateCategoryValue = z.object({
  message_template_id: z.union([z.string(), z.number()]),
  previous_category: z.string().optional(),
  new_category: z.string(),
});

const numberUpdateValue = z.object({
  display_phone_number: z.string().optional(),
  event: z.string(),
  current_limit: z.string().optional(),
});

const userPreferencesValue = z.object({
  metadata,
  user_preferences: z.array(
    z.object({
      wa_id: z.string().optional(),
      user_id: z.string().optional(),
      category: z.string(),
      value: z.enum(['stop', 'resume']),
      timestamp: z.union([z.string(), z.number()]),
    }),
  ),
});

const META_TEMPLATE_STATUS: Record<string, TemplateStatus> = {
  APPROVED: 'approved',
  REJECTED: 'rejected',
  PENDING: 'pending',
  IN_APPEAL: 'pending',
  PAUSED: 'paused',
  DISABLED: 'disabled',
  PENDING_DELETION: 'disabled',
  FLAGGED: 'approved', // still sendable while flagged [VERIFY]
  REINSTATED: 'approved',
};

export function toCategory(v: string | undefined): TemplateCategory | undefined {
  const c = v?.toLowerCase();
  return c === 'marketing' || c === 'utility' || c === 'authentication' ? c : undefined;
}

const tsDate = (s: string | number) => new Date(Number(s) * 1000);
const hash = (v: unknown) =>
  createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 32);

export class WebhookParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookParseError';
  }
}

/**
 * Parses a verified Meta payload into normalised events, one per change item, each with a
 * dedup key that is stable when Meta re-delivers the same change in a different batch.
 */
export function parseMetaWebhook(rawBody: Buffer): NormalizedEvent[] {
  let json: unknown;
  try {
    json = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new WebhookParseError('body is not JSON');
  }
  const env = envelope.safeParse(json);
  if (!env.success || env.data.object !== 'whatsapp_business_account') {
    throw new WebhookParseError('not a WhatsApp Business Account payload');
  }
  const out: NormalizedEvent[] = [];
  for (const entry of env.data.entry) {
    const wabaId = entry.id;
    for (const change of entry.changes) {
      out.push(...parseChange(change.field, change.value, wabaId, entry.time));
    }
  }
  return out;
}

function parseChange(
  field: string,
  value: unknown,
  wabaId: string | undefined,
  time: number | undefined,
): NormalizedEvent[] {
  // Template and number changes carry no ID of their own; the entry time separates a later
  // identical change (e.g. a resubmitted template approved again) from a re-delivery.
  const at = time === undefined ? '' : String(time);
  const unknownEvent = (): NormalizedEvent[] => [
    {
      kind: 'unknown',
      dedupKey: `meta:unknown:${field}:${hash(value)}`,
      field,
      ...(wabaId ? { wabaId } : {}),
    },
  ];
  switch (field) {
    case 'messages': {
      const v = messagesValue.safeParse(value);
      if (!v.success) return unknownEvent();
      const phoneNumberId = v.data.metadata.phone_number_id;
      const contact = v.data.contacts?.[0];
      const events: NormalizedEvent[] = [];
      for (const m of v.data.messages ?? []) {
        // 5g-S10: identifiers are validated before they reach storage (bad ones are dropped).
        const rawFrom = m.from ?? contact?.wa_id;
        const rawBsuid = m.from_user_id ?? contact?.user_id;
        const from = rawFrom && /^\d{8,15}$/.test(rawFrom) ? rawFrom : undefined;
        const bsuid = rawBsuid && /^[A-Za-z0-9._:-]{1,128}$/.test(rawBsuid) ? rawBsuid : undefined;
        events.push({
          kind: 'inbound_message',
          dedupKey: `meta:in:${m.id}`,
          phoneNumberId,
          ...(wabaId ? { wabaId } : {}),
          providerMessageId: m.id,
          ...(from ? { from } : {}),
          ...(bsuid ? { bsuid } : {}),
          ...(contact?.profile?.name ? { profileName: contact.profile.name } : {}),
          messageType: m.type,
          ...(m.text ? { text: m.text.body } : {}),
          ...(inboundSummary(m) ? { summary: inboundSummary(m)! } : {}),
          ...(mediaIdOf(m) ? { mediaId: mediaIdOf(m)! } : {}),
          ...(mediaMimeOf(m) ? { mediaMime: mediaMimeOf(m)! } : {}),
          ...(m.type === 'document' && m.document?.filename
            ? { mediaFilename: m.document.filename.slice(0, 200) }
            : {}),
          timestamp: tsDate(m.timestamp),
        });
      }
      for (const s of v.data.statuses ?? []) {
        const code = s.errors?.[0]?.code;
        events.push({
          kind: 'message_status',
          dedupKey: `meta:st:${s.id}:${s.status}:${s.timestamp}`,
          phoneNumberId,
          providerMessageId: s.id,
          status: s.status,
          timestamp: tsDate(s.timestamp),
          ...(s.biz_opaque_callback_data ? { callbackData: s.biz_opaque_callback_data } : {}),
          ...(s.pricing?.billable !== undefined ? { billable: s.pricing.billable } : {}),
          ...(s.pricing?.category ? { pricingCategory: s.pricing.category } : {}),
          ...(code !== undefined ? { errorCode: String(code) } : {}),
        });
      }
      return events.length ? events : unknownEvent();
    }
    case 'message_template_status_update': {
      const v = templateStatusValue.safeParse(value);
      const status = v.success ? META_TEMPLATE_STATUS[v.data.event.toUpperCase()] : undefined;
      if (!v.success || !status || !wabaId) return unknownEvent();
      return [
        {
          kind: 'template_status',
          dedupKey: `meta:tpl:${String(v.data.message_template_id)}:${v.data.event}:${at}:${hash(value)}`,
          wabaId,
          providerTemplateId: String(v.data.message_template_id),
          ...(v.data.message_template_name ? { name: v.data.message_template_name } : {}),
          ...(v.data.message_template_language
            ? { language: v.data.message_template_language }
            : {}),
          status,
          ...(v.data.reason && v.data.reason !== 'NONE' ? { reason: v.data.reason } : {}),
        },
      ];
    }
    case 'template_category_update': {
      const v = templateCategoryValue.safeParse(value);
      const newCategory = v.success ? toCategory(v.data.new_category) : undefined;
      if (!v.success || !newCategory || !wabaId) return unknownEvent();
      const previousCategory = toCategory(v.data.previous_category);
      return [
        {
          kind: 'template_category',
          dedupKey: `meta:tplcat:${String(v.data.message_template_id)}:${at}:${hash(value)}`,
          wabaId,
          providerTemplateId: String(v.data.message_template_id),
          ...(previousCategory ? { previousCategory } : {}),
          newCategory,
        },
      ];
    }
    case 'phone_number_quality_update':
    case 'account_update': {
      const v = numberUpdateValue.safeParse(value);
      if (!v.success || !wabaId) return unknownEvent();
      return [
        {
          kind: 'number_update',
          dedupKey: `meta:num:${field}:${at}:${hash(value)}`,
          wabaId,
          ...(v.data.display_phone_number ? { displayPhone: v.data.display_phone_number } : {}),
          event: v.data.event,
          ...(v.data.current_limit ? { messagingLimit: v.data.current_limit } : {}),
        },
      ];
    }
    case 'user_preferences': {
      // PROVIDER_FACTS M7: stop/resume for marketing messages only.
      const v = userPreferencesValue.safeParse(value);
      if (!v.success) return unknownEvent();
      return v.data.user_preferences.map((p) => ({
        kind: 'user_preference' as const,
        dedupKey: `meta:pref:${p.wa_id ?? p.user_id ?? ''}:${p.category}:${p.value}:${String(p.timestamp)}`,
        phoneNumberId: v.data.metadata.phone_number_id,
        ...(p.wa_id ? { from: p.wa_id } : {}),
        ...(p.user_id ? { bsuid: p.user_id } : {}),
        category: p.category,
        value: p.value,
        timestamp: tsDate(p.timestamp),
      }));
    }
    default:
      return unknownEvent();
  }
}

type InboundRaw = z.infer<typeof messagesValue>['messages'] extends (infer T)[] | undefined
  ? T
  : never;

/** A short, plain-text description of a non-text inbound message (MSG-006). */
function inboundSummary(m: InboundRaw): string | undefined {
  switch (m.type) {
    case 'button':
      return m.button?.text;
    case 'interactive':
      return m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title;
    case 'reaction':
      return m.reaction?.emoji ? `Reacted ${m.reaction.emoji}` : 'Removed a reaction';
    case 'location':
      return m.location
        ? `Location${m.location.name ? `: ${m.location.name}` : ''} (${m.location.latitude ?? '?'}, ${m.location.longitude ?? '?'})`
        : 'Location';
    case 'image':
    case 'video':
      return m[m.type]?.caption;
    case 'document':
      return m.document?.caption ?? m.document?.filename;
    default:
      return undefined;
  }
}

function mediaMimeOf(m: InboundRaw): string | undefined {
  if (
    m.type === 'image' ||
    m.type === 'video' ||
    m.type === 'document' ||
    m.type === 'audio' ||
    m.type === 'sticker'
  ) {
    const v = m[m.type]?.mime_type;
    return v && /^[a-z]+\/[a-z0-9.+-]+(;.*)?$/i.test(v)
      ? v.split(';')[0]!.trim().toLowerCase()
      : undefined;
  }
  return undefined;
}

function mediaIdOf(m: InboundRaw): string | undefined {
  if (
    m.type === 'image' ||
    m.type === 'video' ||
    m.type === 'document' ||
    m.type === 'audio' ||
    m.type === 'sticker'
  ) {
    return m[m.type]?.id;
  }
  return undefined;
}

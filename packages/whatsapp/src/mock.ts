import { createHash } from 'node:crypto';
import {
  ProviderMediaGoneError,
  type DownloadedMedia,
  type InteractiveMessage,
  type MediaKind,
  type NumberHealth,
  type ProviderAccountRef,
  type ProviderTemplate,
  type SendResult,
  type TemplateCategory,
  type TemplateDefinition,
  type TemplateStatus,
  type WhatsAppProvider,
} from './types';

/**
 * Deterministic mock provider (WA-002). Stateless: every answer is derived from the inputs and
 * the seed, so the web process, the worker and CI see identical behaviour. It never makes a
 * network call. Scenarios are chosen by the input itself:
 *
 * | Input | Outcome |
 * |---|---|
 * | recipient ending 0429 | not accepted, retryable (throughput, 130429) |
 * | recipient ending 0026 | not accepted, permanent (undeliverable, 131026) |
 * | recipient ending 0408 | ambiguous (timeout after send); status webhooks still arrive, matched by callback data |
 * | recipient ending 0131 | accepted, then a `failed` status after `sent` (not billable) |
 * | any other recipient | accepted with a deterministic `wamid.MOCK…` ID |
 * | template name containing `reject` | review outcome REJECTED (INVALID_FORMAT) |
 * | any other template | review outcome APPROVED |
 * | inbound media ID containing `eicar` | download returns the EICAR test file (as a PDF) |
 * | inbound media ID containing `gone` | download fails permanently (expired media) |
 * | inbound media ID containing `doc` | download returns a small PDF |
 * | any other inbound media ID | download returns a tiny PNG |
 *
 * Review outcomes are delivered as signed Meta-format webhooks (`mockTemplateReviewPayload`)
 * through the normal ingress, so the mock exercises the same verification and processing.
 */
export const MOCK_SCENARIOS = Object.freeze({
  throughputSuffix: '0429',
  undeliverableSuffix: '0026',
  ambiguousSuffix: '0408',
  deliveryFailSuffix: '0131',
  rejectMarker: 'reject',
});

const h = (...parts: string[]) => createHash('sha256').update(parts.join('\u0000')).digest('hex');

export function mockTemplateId(wabaId: string, name: string, language: string): string {
  // Numeric like Meta's template IDs.
  return BigInt(`0x${h('tpl', wabaId, name, language).slice(0, 13)}`).toString();
}

export function mockTemplateOutcome(name: string): { status: TemplateStatus; reason?: string } {
  return name.includes(MOCK_SCENARIOS.rejectMarker)
    ? { status: 'rejected', reason: 'INVALID_FORMAT' }
    : { status: 'approved' };
}

/** Synthetic WABA / number identifiers for the mock "connect" flow. Not real numbers. */
export function mockProvisionNumber(seed: string): {
  wabaId: string;
  phoneNumberId: string;
  businessId: string;
  displayPhone: string;
  verifiedName: string;
} {
  const d = h('provision', seed);
  const n = (from: number, len: number) =>
    BigInt(`0x${d.slice(from, from + 12)}`)
      .toString()
      .slice(0, len);
  return {
    wabaId: `9${n(0, 14)}`,
    phoneNumberId: `8${n(12, 14)}`,
    businessId: `7${n(24, 14)}`,
    // +1 555 01xx numbers are reserved for fiction; never a real subscriber.
    displayPhone: `+1 555 01${n(36, 2).padStart(2, '0')}`,
    verifiedName: 'Mock Business',
  };
}

const SAMPLE_TEMPLATES: { name: string; category: TemplateCategory; body: string }[] = [
  { name: 'order_update', category: 'utility', body: 'Hi {{1}}, your order {{2}} has shipped.' },
  {
    name: 'welcome_offer',
    category: 'marketing',
    body: 'Welcome {{1}}! Enjoy 10% off your next order.',
  },
];

export class MockWhatsAppProvider implements WhatsAppProvider {
  readonly name = 'mock' as const;

  constructor(private readonly seed = 'spectra-mock') {}

  private send(to: string, key: string): SendResult {
    const digits = to.replace(/\D/g, '');
    if (digits.endsWith(MOCK_SCENARIOS.throughputSuffix)) {
      return { kind: 'not_accepted', retryable: true, code: '130429', errorClass: 'retryable' };
    }
    if (digits.endsWith(MOCK_SCENARIOS.undeliverableSuffix)) {
      return {
        kind: 'not_accepted',
        retryable: false,
        code: '131026',
        errorClass: 'non_retryable',
      };
    }
    if (digits.endsWith(MOCK_SCENARIOS.ambiguousSuffix)) {
      return { kind: 'ambiguous', reason: 'timeout after send' };
    }
    return {
      kind: 'accepted',
      providerMessageId: `wamid.MOCK${h(this.seed, to, key).slice(0, 32)}`,
    };
  }

  sendText(
    _acc: ProviderAccountRef,
    to: string,
    body: string,
    callbackData?: string,
  ): Promise<SendResult> {
    // 5g-B04: the callback data (our message ID) makes the provider ID unique per message.
    return Promise.resolve(this.send(to, `text:${body}:${callbackData ?? ''}`));
  }

  sendTemplate(
    _acc: ProviderAccountRef,
    to: string,
    tpl: { name: string; language: string },
    params: string[],
    callbackData?: string,
    header?: { type: 'image' | 'video' | 'document'; mediaId: string },
  ): Promise<SendResult> {
    return Promise.resolve(
      this.send(
        to,
        `tpl:${tpl.name}:${tpl.language}:${params.join('|')}:${header?.mediaId ?? ''}:${callbackData ?? ''}`,
      ),
    );
  }

  uploadMedia(
    acc: ProviderAccountRef,
    file: { data: Buffer; mime: string; filename: string },
  ): Promise<{ mediaId: string }> {
    const digest = createHash('sha256').update(file.data).digest('hex');
    return Promise.resolve({
      mediaId: `mockmedia.${h('media', acc.phoneNumberId ?? '', digest).slice(0, 24)}`,
    });
  }

  downloadMedia(
    _acc: ProviderAccountRef,
    mediaId: string,
    maxBytes: number,
  ): Promise<DownloadedMedia> {
    const id = mediaId.toLowerCase();
    if (id.includes('gone')) return Promise.reject(new ProviderMediaGoneError());
    let out: { data: Buffer; mime: string };
    if (id.includes('eicar'))
      out = { data: Buffer.from(`%PDF-1.4\n${MOCK_EICAR}`), mime: 'application/pdf' };
    else if (id.includes('doc'))
      out = { data: Buffer.from('%PDF-1.4\n% synthetic mock document\n'), mime: 'application/pdf' };
    else out = { data: MOCK_PNG, mime: 'image/png' };
    if (out.data.length > maxBytes) return Promise.reject(new Error('media too large'));
    return Promise.resolve(out);
  }

  sendMedia(
    _acc: ProviderAccountRef,
    to: string,
    media: { kind: MediaKind; mediaId: string; caption?: string; filename?: string },
    callbackData?: string,
  ): Promise<SendResult> {
    return Promise.resolve(
      this.send(to, `media:${media.kind}:${media.mediaId}:${callbackData ?? ''}`),
    );
  }

  sendInteractive(
    _acc: ProviderAccountRef,
    to: string,
    message: InteractiveMessage,
    callbackData?: string,
  ): Promise<SendResult> {
    const ids =
      message.type === 'buttons'
        ? message.buttons.map((b) => b.id)
        : message.sections.flatMap((x) => x.rows.map((r) => r.id));
    return Promise.resolve(
      this.send(to, `interactive:${message.type}:${ids.join('|')}:${callbackData ?? ''}`),
    );
  }

  submitTemplate(
    acc: ProviderAccountRef,
    def: TemplateDefinition,
  ): Promise<{ providerTemplateId: string; status: TemplateStatus }> {
    return Promise.resolve({
      providerTemplateId: mockTemplateId(acc.wabaId, def.name, def.language),
      status: 'pending',
    });
  }

  listTemplates(acc: ProviderAccountRef): Promise<ProviderTemplate[]> {
    return Promise.resolve(
      SAMPLE_TEMPLATES.map((t) => ({
        providerTemplateId: mockTemplateId(acc.wabaId, t.name, 'en'),
        name: t.name,
        language: 'en',
        category: t.category,
        status: 'approved' as const,
        definition: {
          name: t.name,
          language: 'en',
          category: t.category,
          body: t.body,
          examples: ['Asha', 'A-1001'],
        },
      })),
    );
  }

  deleteTemplate(): Promise<void> {
    return Promise.resolve();
  }

  getNumberHealth(acc: ProviderAccountRef): Promise<NumberHealth> {
    const p = mockProvisionNumber(acc.wabaId);
    return Promise.resolve({
      displayPhone: p.displayPhone,
      verifiedName: p.verifiedName,
      qualityRating: 'GREEN',
      status: 'CONNECTED',
      messagingLimit: 'TIER_2K',
      nameStatus: 'APPROVED',
    });
  }
}

/** The EICAR anti-malware test string (harmless by design). */
const MOCK_EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
/** A valid 1×1 transparent PNG. */
const MOCK_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** Inbound media message (image or document) in Meta's webhook format (synthetic fixtures). */
export function metaInboundMediaPayload(args: {
  wabaId: string;
  phoneNumberId: string;
  from: string;
  id: string;
  mediaId: string;
  kind: 'image' | 'document';
  caption?: string;
  filename?: string;
  at: Date;
}): object {
  const media =
    args.kind === 'image'
      ? {
          id: args.mediaId,
          mime_type: 'image/png',
          ...(args.caption ? { caption: args.caption } : {}),
        }
      : {
          id: args.mediaId,
          mime_type: 'application/pdf',
          filename: args.filename ?? 'document.pdf',
          ...(args.caption ? { caption: args.caption } : {}),
        };
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: args.wabaId,
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550100', phone_number_id: args.phoneNumberId },
              contacts: [{ wa_id: args.from, profile: { name: 'Test User' } }],
              messages: [
                {
                  from: args.from,
                  id: args.id,
                  timestamp: String(Math.floor(args.at.getTime() / 1000)),
                  type: args.kind,
                  [args.kind]: media,
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

// ---- Meta-format payload builders (mock deliveries and synthetic test fixtures) -----------

const ts = (d: Date) => String(Math.floor(d.getTime() / 1000));

export function mockTemplateReviewPayload(args: {
  wabaId: string;
  providerTemplateId: string;
  name: string;
  language: string;
  /** Entry time; Meta sends seconds, the mock passes any increasing number. */
  time?: number;
}): object {
  const outcome = mockTemplateOutcome(args.name);
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: args.wabaId,
        time: args.time ?? 0,
        changes: [
          {
            field: 'message_template_status_update',
            value: {
              event: outcome.status.toUpperCase(),
              message_template_id: args.providerTemplateId,
              message_template_name: args.name,
              message_template_language: args.language,
              reason: outcome.reason ?? 'NONE',
            },
          },
        ],
      },
    ],
  };
}

export function metaInboundTextPayload(args: {
  wabaId: string;
  phoneNumberId: string;
  from: string;
  id: string;
  text: string;
  at: Date;
}): object {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: args.wabaId,
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550100', phone_number_id: args.phoneNumberId },
              contacts: [{ wa_id: args.from, profile: { name: 'Test User' } }],
              messages: [
                {
                  from: args.from,
                  id: args.id,
                  timestamp: ts(args.at),
                  type: 'text',
                  text: { body: args.text },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

export function metaTemplateCategoryPayload(args: {
  wabaId: string;
  providerTemplateId: string;
  previous: TemplateCategory;
  next: TemplateCategory;
}): object {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: args.wabaId,
        changes: [
          {
            field: 'template_category_update',
            value: {
              message_template_id: args.providerTemplateId,
              previous_category: args.previous.toUpperCase(),
              new_category: args.next.toUpperCase(),
            },
          },
        ],
      },
    ],
  };
}

/**
 * Status webhooks the mock "sends" after an outbound message (MSG-002, BILL-014): `sent`, then
 * `delivered` with pricing (billable, category) or `failed` for the delivery-failure scenario.
 * Field names follow Meta's statuses payload [VERIFY field-level shapes before live use].
 */
export function mockStatusSequence(args: { to: string; category: TemplateCategory }): {
  status: 'sent' | 'delivered' | 'failed';
  billable?: boolean;
  category?: string;
  errorCode?: string;
}[] {
  const digits = args.to.replace(/\D/g, '');
  if (digits.endsWith(MOCK_SCENARIOS.deliveryFailSuffix)) {
    return [{ status: 'sent' }, { status: 'failed', billable: false, errorCode: '131026' }];
  }
  return [
    { status: 'sent', billable: true, category: args.category },
    { status: 'delivered', billable: true, category: args.category },
  ];
}

export function metaStatusPayload(args: {
  wabaId?: string;
  phoneNumberId: string;
  providerMessageId: string;
  recipient: string;
  status: string;
  at: Date;
  callbackData?: string;
  billable?: boolean;
  category?: string;
  errorCode?: string;
}): object {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        ...(args.wabaId ? { id: args.wabaId } : {}),
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550100', phone_number_id: args.phoneNumberId },
              statuses: [
                {
                  id: args.providerMessageId,
                  status: args.status,
                  timestamp: ts(args.at),
                  recipient_id: args.recipient,
                  ...(args.callbackData ? { biz_opaque_callback_data: args.callbackData } : {}),
                  ...(args.billable !== undefined || args.category
                    ? {
                        pricing: {
                          ...(args.billable !== undefined ? { billable: args.billable } : {}),
                          ...(args.category ? { category: args.category } : {}),
                        },
                      }
                    : {}),
                  ...(args.errorCode ? { errors: [{ code: Number(args.errorCode) }] } : {}),
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

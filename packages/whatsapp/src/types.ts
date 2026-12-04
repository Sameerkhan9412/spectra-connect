/**
 * Provider-independent WhatsApp contracts (WA-001, LLD §9). Domain code depends only on these
 * types; provider payload shapes stay inside the adapters and the webhook parser.
 */

export type ProviderName = 'mock' | 'meta-cloud';
export const TEMPLATE_CATEGORIES = ['marketing', 'utility', 'authentication'] as const;
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];

/** Normalised template statuses (TPL-003; Meta's full enum is PARTIAL in PROVIDER_FACTS M4). */
export const TEMPLATE_STATUSES = [
  'draft',
  'pending',
  'approved',
  'rejected',
  'paused',
  'disabled',
] as const;
export type TemplateStatus = (typeof TEMPLATE_STATUSES)[number];

/** What an adapter needs to act for one connected account. The token is decrypted in memory only. */
export interface ProviderAccountRef {
  provider: ProviderName;
  wabaId: string;
  phoneNumberId?: string;
  accessToken?: string;
}

export type ButtonDef =
  | { type: 'quick_reply'; text: string }
  | { type: 'url'; text: string; url: string }
  | { type: 'phone'; text: string; phone: string };

/** Template content in our own shape (TPL-001); adapters translate it to provider formats. */
export interface TemplateDefinition {
  name: string;
  language: string;
  category: TemplateCategory;
  header?:
    { type: 'text'; text: string } | { type: 'image' | 'video' | 'document'; mediaRef?: string };
  body: string;
  footer?: string;
  buttons?: ButtonDef[];
  /** Sample values for the positional variables {{1}}…{{n}}, required by providers for review. */
  examples?: string[];
}

export interface ProviderTemplate {
  providerTemplateId: string;
  name: string;
  language: string;
  category: TemplateCategory;
  status: TemplateStatus;
  rejectionReason?: string;
  definition?: TemplateDefinition;
}

export interface NumberHealth {
  displayPhone: string;
  verifiedName?: string;
  /** e.g. GREEN, YELLOW, RED, UNKNOWN (PROVIDER_FACTS M11, PARTIAL). Stored as given. */
  qualityRating: string;
  /** Number status; must be CONNECTED to send (M11). Stored as given. */
  status: string;
  /** Portfolio messaging limit tier as given by the provider (M9). */
  messagingLimit?: string;
  nameStatus?: string;
}

export type SendResult =
  | { kind: 'accepted'; providerMessageId: string }
  | { kind: 'not_accepted'; retryable: boolean; code: string; errorClass: ErrorClass }
  | { kind: 'ambiguous'; reason: string };

/** WA-012 normalised error classes. */
export type ErrorClass = 'retryable' | 'non_retryable' | 'ambiguous' | 'policy' | 'auth';

/** One normalised webhook change. `dedupKey` is source-specific and stable across retries (WA-007). */
export type NormalizedEvent =
  | {
      kind: 'inbound_message';
      dedupKey: string;
      phoneNumberId: string;
      wabaId?: string;
      providerMessageId: string;
      from?: string;
      bsuid?: string;
      profileName?: string;
      messageType: string;
      text?: string;
      /** Plain-text description of non-text messages (buttons, reactions, location, captions). */
      summary?: string;
      /** Provider media ID: downloaded, stored and scanned by the media job (MEDIA-008). */
      mediaId?: string;
      /** Provider-declared type; used only as a hint (the content is sniffed). */
      mediaMime?: string;
      mediaFilename?: string;
      timestamp: Date;
    }
  | {
      kind: 'message_status';
      dedupKey: string;
      phoneNumberId: string;
      providerMessageId: string;
      status: string;
      timestamp: Date;
      callbackData?: string;
      billable?: boolean;
      pricingCategory?: string;
      errorCode?: string;
    }
  | {
      kind: 'template_status';
      dedupKey: string;
      wabaId: string;
      providerTemplateId: string;
      name?: string;
      language?: string;
      status: TemplateStatus;
      reason?: string;
    }
  | {
      kind: 'template_category';
      dedupKey: string;
      wabaId: string;
      providerTemplateId: string;
      previousCategory?: TemplateCategory;
      newCategory: TemplateCategory;
    }
  | {
      kind: 'number_update';
      dedupKey: string;
      wabaId: string;
      displayPhone?: string;
      event: string;
      messagingLimit?: string;
    }
  | {
      kind: 'user_preference';
      dedupKey: string;
      phoneNumberId: string;
      from?: string;
      bsuid?: string;
      category: string;
      value: 'stop' | 'resume';
      timestamp: Date;
    }
  | { kind: 'unknown'; dedupKey: string; field: string; wabaId?: string };

/** The adapter contract (WA-001). Webhook verification and parsing live in `meta-webhook.ts`. */
export interface WhatsAppProvider {
  readonly name: ProviderName;
  /** `callbackData` is echoed in status webhooks (biz_opaque_callback_data [VERIFY]). */
  sendText(
    acc: ProviderAccountRef,
    to: string,
    body: string,
    callbackData?: string,
  ): Promise<SendResult>;
  sendTemplate(
    acc: ProviderAccountRef,
    to: string,
    tpl: { name: string; language: string },
    params: string[],
    callbackData?: string,
    /** Header media for templates with an image, video or document header (TPL-005). */
    header?: { type: 'image' | 'video' | 'document'; mediaId: string },
  ): Promise<SendResult>;
  submitTemplate(
    acc: ProviderAccountRef,
    def: TemplateDefinition,
  ): Promise<{ providerTemplateId: string; status: TemplateStatus }>;
  listTemplates(acc: ProviderAccountRef): Promise<ProviderTemplate[]>;
  /** Deletes one template (one language) by its provider ID; the name is sent where required. */
  deleteTemplate(
    acc: ProviderAccountRef,
    tpl: { name: string; providerTemplateId: string },
  ): Promise<void>;
  getNumberHealth(acc: ProviderAccountRef): Promise<NumberHealth>;
  /** Uploads a file for sending; IDs are valid 30 days (PROVIDER_FACTS M16, MEDIA-007). */
  uploadMedia(
    acc: ProviderAccountRef,
    file: { data: Buffer; mime: string; filename: string },
  ): Promise<{ mediaId: string }>;
  /**
   * Downloads inbound media (MEDIA-008): webhook media IDs are valid 7 days and the download
   * URL 5 minutes (M16); adapters fetch only from allow-listed provider hosts, bounded in size.
   */
  downloadMedia(
    acc: ProviderAccountRef,
    mediaId: string,
    maxBytes: number,
  ): Promise<DownloadedMedia>;
  sendMedia(
    acc: ProviderAccountRef,
    to: string,
    media: { kind: MediaKind; mediaId: string; caption?: string; filename?: string },
    callbackData?: string,
  ): Promise<SendResult>;
  /** WA-001: reply buttons or a list, inside the customer service window only (M1). */
  sendInteractive(
    acc: ProviderAccountRef,
    to: string,
    message: InteractiveMessage,
    callbackData?: string,
  ): Promise<SendResult>;
}

/** Interactive messages (6b). Limits are checked by the adapters (INTERACTIVE_LIMITS). */
export type InteractiveMessage =
  | {
      type: 'buttons';
      body: string;
      header?: string;
      footer?: string;
      buttons: { id: string; title: string }[];
    }
  | {
      type: 'list';
      body: string;
      header?: string;
      footer?: string;
      /** Label of the button that opens the list. */
      button: string;
      sections: { title?: string; rows: { id: string; title: string; description?: string }[] }[];
    };

export type MediaKind = 'image' | 'video' | 'audio' | 'document';

/** Raised by adapters when inbound media is gone (expired ID) and retrying cannot help. */
export class ProviderMediaGoneError extends Error {
  constructor() {
    super('provider media is no longer available');
    this.name = 'ProviderMediaGoneError';
  }
}

/**
 * A downloaded media file (MEDIA-008). `providerChecksum` says whether the provider supplied a
 * checksum that matched the bytes (`verified`) or supplied none (`absent`, D-070: never proof of
 * integrity; the file is quarantined, scanned and type-checked either way). Omitted by adapters
 * whose provider has no checksum (mock).
 */
export interface DownloadedMedia {
  data: Buffer;
  mime: string;
  providerChecksum?: 'verified' | 'absent';
}

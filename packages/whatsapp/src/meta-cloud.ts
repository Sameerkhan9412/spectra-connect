import { createHash } from 'node:crypto';
import { classifyProviderError } from './errors';
import { META_TEMPLATE_LIMITS } from './limits';
import {
  ProviderMediaGoneError,
  TEMPLATE_CATEGORIES,
  type ButtonDef,
  type DownloadedMedia,
  type ErrorClass,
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
 * Official Meta WhatsApp Cloud API adapter (6b, WA-001/WA-005/WA-012, D-069). Graph API over
 * `fetch`. Contracts follow Meta's documentation as retrieved 04-12-2026 (PROVIDER_FACTS M21);
 * items marked [VERIFY 6g] were not shown as complete examples and must be confirmed against
 * the sandbox before any live use. Live sending stays gated by LIVE_SENDING_ENABLED and, outside
 * production, by the recipient allowlist. Tested with mocked HTTP only.
 *
 * Safety rules:
 * - the access token goes only in the Authorization header, to Meta hosts; never in URLs, logs
 *   or error messages;
 * - a send is retried only after Meta answered with an error (so nothing was sent); a timeout,
 *   a dropped connection or an unreadable reply is `ambiguous` and never retried, and the status
 *   webhook (`biz_opaque_callback_data`) reconciles it;
 * - concurrent or repeated sends with the same callback data in this process share one request
 *   (the durable guard is the dispatch claim in core).
 */

/** Graph API host; the base URL may be overridden only for tests and must be https. */
export const META_GRAPH_BASE_URL = 'https://graph.facebook.com';
/** Default Graph API version, configurable (WHATSAPP_GRAPH_API_VERSION) [VERIFY 6g]. */
export const DEFAULT_GRAPH_API_VERSION = 'v23.0';
export const GRAPH_API_VERSION_RE = /^v\d{1,2}\.\d$/;

/** Documented message limits (PROVIDER_FACTS M21, retrieved 04-12-2026). */
export const MESSAGE_LIMITS = Object.freeze({
  textMax: 4096,
  captionMax: 1024,
  /** Our own caps (not documented by Meta). */
  filenameMax: 240,
  templateParamMax: 1024,
  callbackDataMax: 512,
});

export const INTERACTIVE_LIMITS = Object.freeze({
  buttonsMax: 3,
  buttonIdMax: 256,
  buttonTitleMax: 20,
  buttonBodyMax: 1024,
  listButtonMax: 20,
  listSectionsMax: 10,
  listRowsMax: 10,
  rowIdMax: 200,
  rowTitleMax: 24,
  rowDescriptionMax: 72,
  sectionTitleMax: 24,
  headerTextMax: 60,
  listBodyMax: 4096,
  footerMax: 60,
});

/** Upload rules per kind (PROVIDER_FACTS M16). */
export const META_MEDIA_RULES: Readonly<
  Record<MediaKind, { mimes: readonly string[]; maxBytes: number }>
> = Object.freeze({
  image: { mimes: ['image/jpeg', 'image/png'], maxBytes: 5 * 1024 * 1024 },
  video: { mimes: ['video/mp4', 'video/3gpp'], maxBytes: 16 * 1024 * 1024 },
  audio: {
    mimes: ['audio/aac', 'audio/amr', 'audio/mpeg', 'audio/mp4', 'audio/ogg'],
    maxBytes: 16 * 1024 * 1024,
  },
  document: {
    mimes: [
      'application/pdf',
      'text/plain',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ],
    maxBytes: 100 * 1024 * 1024,
  },
});

/** Hosts that may receive the token for media downloads (6b-S02: exact match) [VERIFY 6g]. */
const MEDIA_HOSTS: ReadonlySet<string> = new Set(['lookaside.fbsbx.com']);
/** Send codes that do not prove the message was refused (6b-S01/B01). */
const SEND_AMBIGUOUS_CODES: ReadonlySet<string> = new Set(['1', '2', '131000', '131016', '133004']);
/** Throttling refusals: safe to retry because Meta refused before processing. */
const SEND_THROTTLE_CODES: ReadonlySet<string> = new Set(['4', '80007', '130429', '131056']);

export interface MetaCloudOptions {
  graphApiVersion?: string;
  fetch?: typeof fetch;
  /** Per request (ms). Default 15 s. */
  timeoutMs?: number;
  /** Extra attempts after a retryable provider error. Default 2. */
  maxRetries?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /**
   * E.164 numbers that may receive messages. `null` means no allowlist (production only; the
   * configuration refuses that elsewhere). An empty list blocks every send.
   */
  recipientAllowlist?: readonly string[] | null;
  log?: (level: 'info' | 'warn', msg: string, fields: Record<string, unknown>) => void;
  now?: () => number;
  /** Tests only. Must be https. */
  baseUrl?: string;
}

/** Thrown by management calls (templates, media, health). Never carries the token. */
export class MetaRequestError extends Error {
  constructor(
    message: string,
    readonly details: {
      op: string;
      httpStatus?: number;
      code?: string;
      subcode?: string;
      errorClass: ErrorClass;
      fbtraceId?: string;
    },
  ) {
    super(message);
    this.name = 'MetaRequestError';
  }
  get retryable(): boolean {
    return this.details.errorClass === 'retryable' || this.details.errorClass === 'ambiguous';
  }
}

type Outcome =
  | { kind: 'ok'; status: number; body: unknown }
  | {
      kind: 'http_error';
      status: number;
      error?: { code: string; subcode?: string; fbtraceId?: string };
    }
  | { kind: 'timeout' }
  | { kind: 'network' };

const DIGITS = /^\d{1,30}$/;
const E164 = /^\+[1-9]\d{7,14}$/;
const MEDIA_ID = /^(?!\.+$)[A-Za-z0-9._-]{1,128}$/; // 6b-S03: never only dots
const MESSAGE_ID = /^[A-Za-z0-9._=:+/-]{1,256}$/;
const TEMPLATE_NAME = /^[a-z0-9_]{1,512}$/;
const LANGUAGE = /^[a-z]{2,3}(_[A-Z]{2,3})?$/;
const RESPONSE_MAX_BYTES = 1024 * 1024;
const RECENT_TTL_MS = 15 * 60_000;
const RECENT_MAX = 5000;

const invalid = (code: string): SendResult => ({
  kind: 'not_accepted',
  retryable: false,
  code,
  errorClass: 'non_retryable',
});

export class MetaCloudProvider implements WhatsAppProvider {
  readonly name = 'meta-cloud' as const;
  private readonly version: string;
  private readonly base: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly allow: ReadonlySet<string> | null;
  private readonly now: () => number;
  private readonly inflight = new Map<string, Promise<SendResult>>();
  private readonly recent = new Map<string, { at: number; result: SendResult }>();

  constructor(private readonly opts: MetaCloudOptions = {}) {
    const version = opts.graphApiVersion ?? DEFAULT_GRAPH_API_VERSION;
    if (!GRAPH_API_VERSION_RE.test(version)) throw new Error('Invalid Graph API version');
    const base = opts.baseUrl ?? META_GRAPH_BASE_URL;
    const u = new URL(base);
    // 6b-S05: another host only in tests; the token must reach nothing but Graph.
    if (u.hostname !== 'graph.facebook.com' && process.env.NODE_ENV !== 'test') {
      throw new Error('The Graph API base URL can only be overridden in tests');
    }
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) {
      throw new Error('The Graph API base URL must be a plain https URL');
    }
    this.version = version;
    this.base = base.replace(/\/+$/, '');
    this.fetchFn = opts.fetch ?? fetch;
    this.timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 15_000, 1000), 120_000);
    this.maxRetries = Math.min(Math.max(opts.maxRetries ?? 2, 0), 5);
    this.backoffBaseMs = opts.backoffBaseMs ?? 500;
    this.backoffMaxMs = opts.backoffMaxMs ?? 8000;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = opts.random ?? Math.random;
    this.now = opts.now ?? Date.now;
    this.allow =
      opts.recipientAllowlist === null || opts.recipientAllowlist === undefined
        ? null
        : new Set(opts.recipientAllowlist.map((n) => n.replace(/\D/g, '')));
  }

  // ------------------------------------------------------------------ sends

  sendText(
    acc: ProviderAccountRef,
    to: string,
    body: string,
    callbackData?: string,
  ): Promise<SendResult> {
    if (body.length < 1 || body.length > MESSAGE_LIMITS.textMax) {
      return Promise.resolve(invalid('INVALID_TEXT'));
    }
    return this.send(acc, to, { type: 'text', text: { body, preview_url: false } }, callbackData);
  }

  sendTemplate(
    acc: ProviderAccountRef,
    to: string,
    tpl: { name: string; language: string },
    params: string[],
    callbackData?: string,
    header?: { type: 'image' | 'video' | 'document'; mediaId: string },
  ): Promise<SendResult> {
    if (!TEMPLATE_NAME.test(tpl.name) || !LANGUAGE.test(tpl.language)) {
      return Promise.resolve(invalid('INVALID_TEMPLATE'));
    }
    if (
      params.length > META_TEMPLATE_LIMITS.variablesMax ||
      params.some((p) => p.length < 1 || p.length > MESSAGE_LIMITS.templateParamMax)
    ) {
      return Promise.resolve(invalid('INVALID_TEMPLATE_PARAMS'));
    }
    if (header && !MEDIA_ID.test(header.mediaId)) return Promise.resolve(invalid('INVALID_MEDIA'));
    // Component shape [VERIFY 6g]: header media parameter and positional body text parameters.
    const components: Record<string, unknown>[] = [];
    if (header) {
      components.push({
        type: 'header',
        parameters: [{ type: header.type, [header.type]: { id: header.mediaId } }],
      });
    }
    if (params.length > 0) {
      components.push({
        type: 'body',
        parameters: params.map((text) => ({ type: 'text', text })),
      });
    }
    return this.send(
      acc,
      to,
      {
        type: 'template',
        template: {
          name: tpl.name,
          language: { code: tpl.language },
          ...(components.length ? { components } : {}),
        },
      },
      callbackData,
    );
  }

  sendMedia(
    acc: ProviderAccountRef,
    to: string,
    media: { kind: MediaKind; mediaId: string; caption?: string; filename?: string },
    callbackData?: string,
  ): Promise<SendResult> {
    if (!MEDIA_ID.test(media.mediaId)) return Promise.resolve(invalid('INVALID_MEDIA'));
    if (media.caption !== undefined) {
      if (media.kind === 'audio' || media.caption.length > MESSAGE_LIMITS.captionMax) {
        return Promise.resolve(invalid('INVALID_CAPTION'));
      }
    }
    if (media.filename !== undefined && media.filename.length > MESSAGE_LIMITS.filenameMax) {
      return Promise.resolve(invalid('INVALID_FILENAME'));
    }
    const obj: Record<string, string> = { id: media.mediaId };
    if (media.caption) obj.caption = media.caption;
    if (media.kind === 'document' && media.filename) obj.filename = media.filename;
    return this.send(acc, to, { type: media.kind, [media.kind]: obj }, callbackData);
  }

  sendInteractive(
    acc: ProviderAccountRef,
    to: string,
    message: InteractiveMessage,
    callbackData?: string,
  ): Promise<SendResult> {
    const problem = interactiveProblem(message);
    if (problem) return Promise.resolve(invalid(problem));
    const common = {
      ...(message.header ? { header: { type: 'text', text: message.header } } : {}),
      body: { text: message.body },
      ...(message.footer ? { footer: { text: message.footer } } : {}),
    };
    const interactive =
      message.type === 'buttons'
        ? {
            type: 'button',
            ...common,
            action: {
              buttons: message.buttons.map((b) => ({
                type: 'reply',
                reply: { id: b.id, title: b.title },
              })),
            },
          }
        : {
            type: 'list',
            ...common,
            action: {
              button: message.button,
              sections: message.sections.map((s) => ({
                ...(s.title ? { title: s.title } : {}),
                rows: s.rows.map((r) => ({
                  id: r.id,
                  title: r.title,
                  ...(r.description ? { description: r.description } : {}),
                })),
              })),
            },
          };
    return this.send(acc, to, { type: 'interactive', interactive }, callbackData);
  }

  private async send(
    acc: ProviderAccountRef,
    to: string,
    content: Record<string, unknown>,
    callbackData?: string,
  ): Promise<SendResult> {
    if (acc.provider !== this.name) return invalid('INVALID_ACCOUNT'); // 6b-S06
    if (!acc.phoneNumberId || !DIGITS.test(acc.phoneNumberId)) return invalid('INVALID_ACCOUNT');
    if (!acc.accessToken) {
      return {
        kind: 'not_accepted',
        retryable: false,
        code: 'NO_ACCESS_TOKEN',
        errorClass: 'auth',
      };
    }
    if (!E164.test(to)) return invalid('INVALID_RECIPIENT'); // BSUID sends [VERIFY 6g]
    const digits = to.replace(/\D/g, '');
    if (this.allow && !this.allow.has(digits)) {
      this.log('warn', 'send blocked by recipient allowlist', { to: mask(digits) });
      return {
        kind: 'not_accepted',
        retryable: false,
        code: 'RECIPIENT_NOT_ALLOWLISTED',
        errorClass: 'policy',
      };
    }
    if (callbackData !== undefined && callbackData.length > MESSAGE_LIMITS.callbackDataMax) {
      return invalid('INVALID_CALLBACK_DATA');
    }
    const body = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: digits,
      ...content,
      ...(callbackData ? { biz_opaque_callback_data: callbackData } : {}),
    };
    if (!callbackData) return this.sendOnce(acc, body);
    // Duplicate-send guard (process-local): same number and callback data share one request.
    const key = `${acc.phoneNumberId}:${callbackData}`;
    this.prune();
    const done = this.recent.get(key);
    if (done) return done.result;
    const running = this.inflight.get(key);
    if (running) return running;
    const p = this.sendOnce(acc, body).then((result) => {
      if (result.kind === 'accepted' || result.kind === 'ambiguous') {
        this.recent.set(key, { at: this.now(), result });
      }
      return result;
    });
    this.inflight.set(key, p);
    try {
      return await p;
    } finally {
      this.inflight.delete(key);
    }
  }

  private async sendOnce(acc: ProviderAccountRef, body: object): Promise<SendResult> {
    for (let attempt = 0; ; attempt++) {
      const out = await this.request('POST', `/${acc.phoneNumberId!}/messages`, acc.accessToken!, {
        json: body,
      });
      if (out.kind === 'ok') {
        const id = firstMessageId(out.body);
        if (id) return { kind: 'accepted', providerMessageId: id };
        this.log('warn', 'send succeeded without a readable message id', { op: 'send' });
        return { kind: 'ambiguous', reason: 'unreadable success response' };
      }
      if (out.kind === 'timeout') return { kind: 'ambiguous', reason: 'timeout' };
      if (out.kind === 'network') return { kind: 'ambiguous', reason: 'connection failed' };
      // 6b-S01/B01: a server error, or a "temporarily unavailable / unknown" code, does not
      // prove the message was not queued; it is ambiguous and never re-sent [VERIFY 6g].
      if (out.status >= 500 || (out.error && SEND_AMBIGUOUS_CODES.has(out.error.code))) {
        this.log('warn', 'send outcome unknown', {
          op: 'send',
          httpStatus: out.status,
          code: out.error?.code,
          fbtraceId: out.error?.fbtraceId,
        });
        return { kind: 'ambiguous', reason: `http ${out.status}` };
      }
      // A 4xx error answer: Meta refused the message.
      if (!out.error && out.status !== 429) return invalid(`HTTP_${out.status}`);
      const code = out.error?.code ?? `HTTP_${out.status}`;
      const errorClass = classifyProviderError({
        ...(out.error ? { code: out.error.code } : {}),
        httpStatus: out.status,
      });
      this.log('warn', 'send not accepted', {
        op: 'send',
        httpStatus: out.status,
        code,
        fbtraceId: out.error?.fbtraceId,
        attempt,
      });
      // Only definite throttling refusals are retried here; others go back to core.
      const throttled = out.status === 429 || SEND_THROTTLE_CODES.has(code);
      if (errorClass === 'retryable' && throttled && attempt < this.maxRetries) {
        await this.sleep(this.backoff(attempt));
        continue;
      }
      return { kind: 'not_accepted', retryable: errorClass === 'retryable', code, errorClass };
    }
  }

  // ------------------------------------------------------------------ media

  async uploadMedia(
    acc: ProviderAccountRef,
    file: { data: Buffer; mime: string; filename: string },
  ): Promise<{ mediaId: string }> {
    const { token, phone } = this.creds(acc, 'upload');
    const kind = (Object.keys(META_MEDIA_RULES) as MediaKind[]).find((k) =>
      META_MEDIA_RULES[k].mimes.includes(file.mime),
    );
    if (!kind) throw this.localError('upload', 'Unsupported media type for WhatsApp');
    if (file.data.length === 0 || file.data.length > META_MEDIA_RULES[kind].maxBytes) {
      throw this.localError('upload', 'Media size outside the WhatsApp limit');
    }
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', file.mime);
    form.append(
      'file',
      new Blob([new Uint8Array(file.data)], { type: file.mime }),
      file.filename.slice(0, MESSAGE_LIMITS.filenameMax),
    );
    const body = await this.call('upload', 'POST', `/${phone}/media`, token, { form }, false);
    const id = (body as { id?: unknown }).id;
    if (typeof id !== 'string' || !MEDIA_ID.test(id)) {
      throw this.localError('upload', 'Unreadable upload response', 'ambiguous');
    }
    return { mediaId: id };
  }

  async downloadMedia(
    acc: ProviderAccountRef,
    mediaId: string,
    maxBytes: number,
  ): Promise<DownloadedMedia> {
    const { token, phone } = this.creds(acc, 'download');
    if (!MEDIA_ID.test(mediaId)) throw new ProviderMediaGoneError();
    // The download URL expires after 5 minutes; on 404 fetch a fresh one once (M16).
    for (let round = 0; round < 2; round++) {
      let info: unknown;
      try {
        info = await this.call(
          'media_info',
          'GET',
          `/${mediaId}`,
          token,
          { query: { phone_number_id: phone } },
          true,
        );
      } catch (err) {
        if (err instanceof MetaRequestError && isGone(err)) throw new ProviderMediaGoneError();
        throw err;
      }
      const m = info as {
        url?: unknown;
        mime_type?: unknown;
        sha256?: unknown;
        file_size?: unknown;
      };
      if (typeof m.url !== 'string' || !allowedMediaUrl(m.url)) {
        throw this.localError('download', 'Media URL is not on an allowed Meta host');
      }
      const declared = Number(m.file_size);
      if (Number.isFinite(declared) && declared > maxBytes) throw new Error('media too large');
      const got = await this.fetchMedia(m.url, token, maxBytes);
      if (got === 'not_found') continue;
      let providerChecksum: 'verified' | 'absent' = 'verified';
      if (typeof m.sha256 !== 'string' || m.sha256.length === 0) {
        // 6b-S04 / D-070: accepted for quarantine and scanning, never as proof of integrity; the
        // stored file records the missing checksum [VERIFY 6g].
        this.log('warn', 'media without checksum', { op: 'download' });
        providerChecksum = 'absent';
      } else {
        const hex = createHash('sha256').update(got).digest('hex');
        const b64 = createHash('sha256').update(got).digest('base64');
        if (m.sha256.toLowerCase() !== hex && m.sha256 !== b64) {
          throw this.localError('download', 'Media checksum mismatch');
        }
      }
      const mime =
        typeof m.mime_type === 'string' &&
        /^[a-z]+\/[a-z0-9.+-]+$/.test(m.mime_type.split(';')[0]!.trim())
          ? m.mime_type.split(';')[0]!.trim()
          : 'application/octet-stream';
      return { data: got, mime, providerChecksum };
    }
    throw new ProviderMediaGoneError();
  }

  private async fetchMedia(
    url: string,
    token: string,
    maxBytes: number,
  ): Promise<Buffer | 'not_found'> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: ctrl.signal,
      });
      if (res.status === 404) {
        await res.body?.cancel();
        return 'not_found';
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw this.localError('download', `Media download failed (${res.status})`, 'retryable');
      }
      const data = await readCapped(res, maxBytes);
      if (!data) throw new Error('media too large');
      return data;
    } catch (err) {
      if (err instanceof MetaRequestError || (err as Error).message === 'media too large')
        throw err;
      throw this.localError('download', 'Media download did not complete', 'retryable');
    } finally {
      clearTimeout(timer);
    }
  }

  // -------------------------------------------------------------- templates

  async submitTemplate(
    acc: ProviderAccountRef,
    def: TemplateDefinition,
  ): Promise<{ providerTemplateId: string; status: TemplateStatus }> {
    const { token, waba } = this.creds(acc, 'template_submit');
    const components = templateComponents(def);
    const body = await this.call(
      'template_submit',
      'POST',
      `/${waba}/message_templates`,
      token,
      {
        json: {
          name: def.name,
          language: def.language,
          category: def.category.toUpperCase(),
          components,
        },
      },
      false,
    );
    const r = body as { id?: unknown; status?: unknown };
    if (typeof r.id !== 'string' || !DIGITS.test(r.id)) {
      throw this.localError('template_submit', 'Unreadable template response', 'ambiguous');
    }
    return { providerTemplateId: r.id, status: templateStatus(r.status) };
  }

  async listTemplates(acc: ProviderAccountRef): Promise<ProviderTemplate[]> {
    const { token, waba } = this.creds(acc, 'template_list');
    const out: ProviderTemplate[] = [];
    let after: string | undefined;
    for (let page = 0; page < 50; page++) {
      const body = (await this.call(
        'template_list',
        'GET',
        `/${waba}/message_templates`,
        token,
        {
          query: {
            fields: 'id,name,language,category,status,rejected_reason,components',
            limit: '100',
            ...(after ? { after } : {}),
          },
        },
        true,
      )) as { data?: unknown; paging?: { cursors?: { after?: unknown }; next?: unknown } };
      for (const t of Array.isArray(body.data) ? body.data : []) {
        const parsed = parseTemplate(t);
        if (parsed) out.push(parsed);
      }
      const next = body.paging?.cursors?.after;
      if (!body.paging?.next || typeof next !== 'string' || next.length > 512) break;
      after = next;
    }
    return out;
  }

  async deleteTemplate(
    acc: ProviderAccountRef,
    tpl: { name: string; providerTemplateId: string },
  ): Promise<void> {
    const { token, waba } = this.creds(acc, 'template_delete');
    if (!TEMPLATE_NAME.test(tpl.name) || !DIGITS.test(tpl.providerTemplateId)) {
      throw this.localError('template_delete', 'Invalid template reference');
    }
    const body = await this.call(
      'template_delete',
      'DELETE',
      `/${waba}/message_templates`,
      token,
      { query: { hsm_id: tpl.providerTemplateId, name: tpl.name } },
      true,
    );
    if ((body as { success?: unknown }).success !== true) {
      throw this.localError('template_delete', 'Template delete not confirmed', 'ambiguous');
    }
  }

  async getNumberHealth(acc: ProviderAccountRef): Promise<NumberHealth> {
    const { token, phone } = this.creds(acc, 'number_health');
    const b = (await this.call(
      'number_health',
      'GET',
      `/${phone}`,
      token,
      { query: { fields: 'display_phone_number,verified_name,quality_rating,status,name_status' } },
      true,
    )) as Record<string, unknown>;
    const str = (v: unknown, max = 64) =>
      typeof v === 'string' && v.length <= max ? v : undefined;
    return {
      displayPhone: str(b.display_phone_number, 32) ?? '',
      ...(str(b.verified_name, 256) ? { verifiedName: str(b.verified_name, 256)! } : {}),
      qualityRating: str(b.quality_rating) ?? 'UNKNOWN',
      status: str(b.status) ?? 'UNKNOWN',
      ...(str(b.name_status) ? { nameStatus: str(b.name_status)! } : {}),
    };
  }

  // ---------------------------------------------------------------- plumbing

  private creds(acc: ProviderAccountRef, op: string) {
    if (acc.provider !== this.name) throw this.localError(op, 'Account is not a Cloud API account');
    if (!acc.accessToken) throw this.localError(op, 'No access token for this account', 'auth');
    if (acc.phoneNumberId !== undefined && !DIGITS.test(acc.phoneNumberId)) {
      throw this.localError(op, 'Invalid phone number ID');
    }
    if (!DIGITS.test(acc.wabaId) && op.startsWith('template')) {
      throw this.localError(op, 'Invalid WhatsApp Business Account ID');
    }
    if (!acc.phoneNumberId && !op.startsWith('template')) {
      throw this.localError(op, 'A phone number ID is required');
    }
    return { token: acc.accessToken, phone: acc.phoneNumberId ?? '', waba: acc.wabaId };
  }

  /** Management call: retries retryable errors; timeouts are retried only when idempotent. */
  private async call(
    op: string,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    token: string,
    payload: { json?: unknown; form?: FormData; query?: Record<string, string> },
    idempotent: boolean,
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const out = await this.request(method, path, token, payload);
      if (out.kind === 'ok') return out.body;
      let errorClass: ErrorClass;
      let code: string | undefined;
      if (out.kind === 'http_error') {
        code = out.error?.code;
        errorClass = classifyProviderError({
          ...(code ? { code } : {}),
          httpStatus: out.status,
        });
      } else {
        errorClass = idempotent ? 'retryable' : 'ambiguous';
      }
      this.log('warn', 'graph request failed', {
        op,
        httpStatus: out.kind === 'http_error' ? out.status : undefined,
        code,
        fbtraceId: out.kind === 'http_error' ? out.error?.fbtraceId : undefined,
        outcome: out.kind,
        attempt,
      });
      if (errorClass === 'retryable' && attempt < this.maxRetries) {
        await this.sleep(this.backoff(attempt));
        continue;
      }
      throw new MetaRequestError(
        out.kind === 'http_error'
          ? `Meta API error ${code ?? 'unknown'} (HTTP ${out.status}) on ${op}`
          : `Meta API ${out.kind} on ${op}`,
        {
          op,
          errorClass,
          ...(out.kind === 'http_error' ? { httpStatus: out.status } : {}),
          ...(code ? { code } : {}),
          ...(out.kind === 'http_error' && out.error?.subcode
            ? { subcode: out.error.subcode }
            : {}),
          ...(out.kind === 'http_error' && out.error?.fbtraceId
            ? { fbtraceId: out.error.fbtraceId }
            : {}),
        },
      );
    }
  }

  private async request(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    token: string,
    payload: { json?: unknown; form?: FormData; query?: Record<string, string> },
  ): Promise<Outcome> {
    const url = new URL(`${this.base}/${this.version}${path}`);
    for (const [k, v] of Object.entries(payload.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    let body: string | FormData | undefined;
    if (payload.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(payload.json);
    } else if (payload.form) {
      body = payload.form;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: 'error',
        signal: ctrl.signal,
      });
    } catch {
      clearTimeout(timer);
      return ctrl.signal.aborted ? { kind: 'timeout' } : { kind: 'network' };
    }
    let parsed: unknown;
    try {
      const raw = await readCapped(res, RESPONSE_MAX_BYTES);
      parsed = raw && raw.length ? JSON.parse(raw.toString('utf8')) : undefined;
    } catch {
      clearTimeout(timer);
      if (ctrl.signal.aborted) return { kind: 'timeout' };
      return res.ok ? { kind: 'ok', status: res.status, body: undefined } : httpError(res.status);
    }
    clearTimeout(timer);
    if (res.ok) return { kind: 'ok', status: res.status, body: parsed ?? {} };
    return httpError(res.status, parsed);
  }

  private backoff(attempt: number): number {
    const cap = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** attempt);
    return Math.floor(cap / 2 + this.random() * (cap / 2)); // jittered, at least half the cap
  }

  private prune() {
    const cutoff = this.now() - RECENT_TTL_MS;
    for (const [k, v] of this.recent) {
      if (v.at >= cutoff && this.recent.size <= RECENT_MAX) break;
      this.recent.delete(k);
    }
  }

  private localError(op: string, message: string, errorClass: ErrorClass = 'non_retryable') {
    return new MetaRequestError(message, { op, errorClass });
  }

  private log(level: 'info' | 'warn', msg: string, fields: Record<string, unknown>) {
    this.opts.log?.(level, msg, fields);
  }
}

// ------------------------------------------------------------------ helpers

function httpError(status: number, body?: unknown): Outcome {
  const e = (body as { error?: Record<string, unknown> } | undefined)?.error;
  if (!e || (typeof e.code !== 'number' && typeof e.code !== 'string')) {
    return { kind: 'http_error', status };
  }
  return {
    kind: 'http_error',
    status,
    error: {
      code: String(e.code).slice(0, 12),
      ...(typeof e.error_subcode === 'number' || typeof e.error_subcode === 'string'
        ? { subcode: String(e.error_subcode).slice(0, 12) }
        : {}),
      ...(typeof e.fbtrace_id === 'string' ? { fbtraceId: e.fbtrace_id.slice(0, 64) } : {}),
    },
  };
}

function isGone(err: MetaRequestError): boolean {
  return (
    err.details.httpStatus === 404 ||
    (err.details.code === '100' && err.details.subcode === '33') ||
    err.details.code === '131052'
  );
}

/** Reads a response body up to `max` bytes; null when it is larger. */
async function readCapped(res: Response, max: number): Promise<Buffer | null> {
  if (!res.body) return Buffer.alloc(0);
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    await res.body.cancel();
    return null;
  }
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const chunk = (await reader.read()) as { done: boolean; value?: Uint8Array };
    if (chunk.done || !chunk.value) break;
    const value = chunk.value;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function firstMessageId(body: unknown): string | null {
  const m = (body as { messages?: unknown } | undefined)?.messages;
  if (!Array.isArray(m) || m.length !== 1) return null;
  const id = (m[0] as { id?: unknown }).id;
  return typeof id === 'string' && MESSAGE_ID.test(id) ? id : null;
}

function allowedMediaUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return (
    u.protocol === 'https:' &&
    !u.username &&
    !u.password &&
    (u.port === '' || u.port === '443') &&
    MEDIA_HOSTS.has(u.hostname)
  );
}

function mask(digits: string): string {
  return digits.length > 4 ? `…${digits.slice(-4)}` : '…';
}

function interactiveProblem(m: InteractiveMessage): string | null {
  const L = INTERACTIVE_LIMITS;
  const within = (s: string | undefined, max: number, required = false) =>
    s === undefined ? !required : s.length >= 1 && s.length <= max;
  if (!within(m.header, L.headerTextMax) || !within(m.footer, L.footerMax)) {
    return 'INVALID_INTERACTIVE';
  }
  if (m.type === 'buttons') {
    if (!within(m.body, L.buttonBodyMax, true)) return 'INVALID_INTERACTIVE';
    if (m.buttons.length < 1 || m.buttons.length > L.buttonsMax) return 'INVALID_INTERACTIVE';
    const titles = new Set<string>();
    const ids = new Set<string>();
    for (const b of m.buttons) {
      if (!within(b.id, L.buttonIdMax, true) || !within(b.title, L.buttonTitleMax, true)) {
        return 'INVALID_INTERACTIVE';
      }
      if (titles.has(b.title) || ids.has(b.id)) return 'INVALID_INTERACTIVE';
      titles.add(b.title);
      ids.add(b.id);
    }
    return null;
  }
  if (!within(m.body, L.listBodyMax, true) || !within(m.button, L.listButtonMax, true)) {
    return 'INVALID_INTERACTIVE';
  }
  if (m.sections.length < 1 || m.sections.length > L.listSectionsMax) return 'INVALID_INTERACTIVE';
  const rows = m.sections.flatMap((s) => s.rows);
  if (rows.length < 1 || rows.length > L.listRowsMax) return 'INVALID_INTERACTIVE';
  const ids = new Set<string>();
  for (const s of m.sections) {
    if (s.rows.length < 1) return 'INVALID_INTERACTIVE';
    // A title is needed when there is more than one section [VERIFY 6g].
    if (!within(s.title, L.sectionTitleMax, m.sections.length > 1)) return 'INVALID_INTERACTIVE';
  }
  for (const r of rows) {
    if (
      !within(r.id, L.rowIdMax, true) ||
      !within(r.title, L.rowTitleMax, true) ||
      !within(r.description, L.rowDescriptionMax) ||
      ids.has(r.id)
    ) {
      return 'INVALID_INTERACTIVE';
    }
    ids.add(r.id);
  }
  return null;
}

/** Our template definition → Meta creation components (TPL-001). */
export function templateComponents(def: TemplateDefinition): Record<string, unknown>[] {
  const L = META_TEMPLATE_LIMITS;
  const bad = (msg: string) =>
    new MetaRequestError(msg, { op: 'template_submit', errorClass: 'non_retryable' });
  if (!TEMPLATE_NAME.test(def.name) || def.name.length > L.nameMax)
    throw bad('Invalid template name');
  if (!LANGUAGE.test(def.language)) throw bad('Invalid template language');
  if (def.body.length < 1 || def.body.length > L.bodyMax) throw bad('Body length outside limits');
  const out: Record<string, unknown>[] = [];
  if (def.header?.type === 'text') {
    if (def.header.text.length < 1 || def.header.text.length > L.headerTextMax) {
      throw bad('Header length outside limits');
    }
    if (def.header.text.includes('{{')) throw bad('Header variables are not supported');
    out.push({ type: 'HEADER', format: 'TEXT', text: def.header.text });
  } else if (def.header) {
    if (!def.header.mediaRef) throw bad('A media header needs an uploaded sample handle');
    out.push({
      type: 'HEADER',
      format: def.header.type.toUpperCase(),
      example: { header_handle: [def.header.mediaRef] },
    });
  }
  const vars = new Set(def.body.match(/\{\{\d+\}\}/g) ?? []).size;
  if (vars > L.variablesMax) throw bad('Too many variables');
  if (vars > 0 && (def.examples?.length ?? 0) < vars) throw bad('Every variable needs an example');
  out.push({
    type: 'BODY',
    text: def.body,
    ...(vars > 0 ? { example: { body_text: [def.examples!.slice(0, vars)] } } : {}),
  });
  if (def.footer) {
    if (def.footer.length > L.footerMax) throw bad('Footer length outside limits');
    out.push({ type: 'FOOTER', text: def.footer });
  }
  if (def.buttons?.length) {
    const b = def.buttons;
    const n = (t: ButtonDef['type']) => b.filter((x) => x.type === t).length;
    if (
      b.length > L.buttonsMax ||
      n('quick_reply') > L.quickReplyMax ||
      n('url') > L.urlButtonsMax ||
      n('phone') > L.phoneButtonsMax ||
      b.some((x) => x.text.length < 1 || x.text.length > L.buttonTextMax)
    ) {
      throw bad('Buttons outside limits');
    }
    out.push({
      type: 'BUTTONS',
      buttons: b.map((x) =>
        x.type === 'quick_reply'
          ? { type: 'QUICK_REPLY', text: x.text }
          : x.type === 'url'
            ? { type: 'URL', text: x.text, url: x.url }
            : { type: 'PHONE_NUMBER', text: x.text, phone_number: x.phone },
      ),
    });
  }
  return out;
}

function templateStatus(raw: unknown): TemplateStatus {
  switch (typeof raw === 'string' ? raw.toUpperCase() : '') {
    case 'APPROVED':
      return 'approved';
    case 'REJECTED':
      return 'rejected';
    case 'PAUSED':
      return 'paused';
    case 'DISABLED':
    case 'DELETED':
      return 'disabled';
    default:
      return 'pending'; // PENDING, IN_APPEAL and unknown states are not sendable
  }
}

function parseTemplate(raw: unknown): ProviderTemplate | null {
  const t = raw as Record<string, unknown>;
  if (typeof t.id !== 'string' || !DIGITS.test(t.id)) return null;
  if (typeof t.name !== 'string' || typeof t.language !== 'string') return null;
  const category = typeof t.category === 'string' ? t.category.toLowerCase() : '';
  if (!(TEMPLATE_CATEGORIES as readonly string[]).includes(category)) return null;
  const reason =
    typeof t.rejected_reason === 'string' && t.rejected_reason !== 'NONE'
      ? t.rejected_reason.slice(0, 200)
      : undefined;
  const def = definitionFrom(t.name, t.language, category as TemplateCategory, t.components);
  return {
    providerTemplateId: t.id,
    name: t.name,
    language: t.language,
    category: category as TemplateCategory,
    status: templateStatus(t.status),
    ...(reason ? { rejectionReason: reason } : {}),
    ...(def ? { definition: def } : {}),
  };
}

function definitionFrom(
  name: string,
  language: string,
  category: TemplateCategory,
  components: unknown,
): TemplateDefinition | undefined {
  if (!Array.isArray(components)) return undefined;
  let body: string | undefined;
  const def: Omit<TemplateDefinition, 'body'> & { body?: string } = { name, language, category };
  for (const c of components as Record<string, unknown>[]) {
    const type = typeof c.type === 'string' ? c.type.toUpperCase() : '';
    if (type === 'BODY' && typeof c.text === 'string') {
      body = c.text;
      const ex = (c.example as { body_text?: unknown } | undefined)?.body_text;
      if (Array.isArray(ex) && Array.isArray(ex[0])) {
        def.examples = (ex[0] as unknown[]).filter((v): v is string => typeof v === 'string');
      }
    } else if (type === 'HEADER') {
      const format = typeof c.format === 'string' ? c.format.toUpperCase() : '';
      if (format === 'TEXT' && typeof c.text === 'string')
        def.header = { type: 'text', text: c.text };
      else if (format === 'IMAGE' || format === 'VIDEO' || format === 'DOCUMENT') {
        def.header = { type: format.toLowerCase() as 'image' };
      }
    } else if (type === 'FOOTER' && typeof c.text === 'string') {
      def.footer = c.text;
    } else if (type === 'BUTTONS' && Array.isArray(c.buttons)) {
      const buttons: ButtonDef[] = [];
      for (const b of c.buttons as Record<string, unknown>[]) {
        const text = typeof b.text === 'string' ? b.text : '';
        if (b.type === 'QUICK_REPLY') buttons.push({ type: 'quick_reply', text });
        else if (b.type === 'URL' && typeof b.url === 'string')
          buttons.push({ type: 'url', text, url: b.url });
        else if (b.type === 'PHONE_NUMBER' && typeof b.phone_number === 'string')
          buttons.push({ type: 'phone', text, phone: b.phone_number });
      }
      if (buttons.length) def.buttons = buttons;
    }
  }
  return body === undefined ? undefined : { ...def, body };
}

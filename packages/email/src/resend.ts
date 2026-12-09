import { createHash } from 'node:crypto';
import { PermanentEmailError, type EmailSender, type OutgoingEmail } from './types';

/**
 * Resend adapter (Phase 6f, ADR-007). Account and service email only, never marketing.
 *
 * Facts verified 09-12-2026 from Resend's documentation (PROVIDER_FACTS E1-E6): `POST
 * https://api.resend.com/emails`, `Authorization: Bearer`, a mandatory `User-Agent`, an
 * `Idempotency-Key` of 1-256 characters kept for 24 hours, at most 50 recipients (we send one),
 * response `{ "id": ... }`. The base URL is fixed in code, not configuration, so a changed
 * environment variable can never redirect the API key to another host.
 *
 * Retry rule (the lesson of the media review M1): only an answer that a retry can never change is
 * permanent. Rate limits, quotas, rotated or unverified-domain configuration problems and server
 * errors are retried, so an operator mistake does not lose messages.
 */
export interface ResendOptions {
  apiKey: string;
  /** `Name <address@verified-domain>` */
  from: string;
  replyTo?: string;
  userAgent?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const BASE = 'https://api.resend.com/emails';
const FROM = /^(?:[^<>\r\n]{1,100} )?<?[^\s@<>]{1,64}@[^\s@<>]{1,253}>?$/;

export class ResendError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'ResendError';
  }
}

/** Statuses whose answer can never change by retrying the same request. */
export function isPermanentResend(status: number, code: string): boolean {
  if (status === 409) return code === 'invalid_idempotent_request';
  return [400, 404, 405, 422].includes(status) && code !== 'invalid_idempotency_key';
}

export function validateResendKey(key: string): boolean {
  return /^re_[A-Za-z0-9_]{16,}$/.test(key);
}

const idempotencyKey = (k: string) =>
  k.length >= 1 && k.length <= 256 ? k : createHash('sha256').update(k).digest('hex');

export function createResendSender(o: ResendOptions): EmailSender {
  if (!validateResendKey(o.apiKey))
    throw new Error('RESEND_API_KEY does not look like a Resend key');
  if (!FROM.test(o.from)) throw new Error('EMAIL_FROM must look like Name <address@domain>');
  const f = o.fetch ?? fetch;
  const timeoutMs = o.timeoutMs ?? 15_000;
  return {
    name: 'provider',
    async send(msg: OutgoingEmail) {
      if (/[\r\n]/.test(msg.subject) || /[\r\n]/.test(msg.to)) {
        throw new PermanentEmailError('invalid header value');
      }
      let res: Response;
      try {
        res = await f(BASE, {
          method: 'POST',
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            authorization: `Bearer ${o.apiKey}`,
            'content-type': 'application/json',
            'user-agent': o.userAgent ?? 'spectra-connect/1.0',
            'idempotency-key': idempotencyKey(msg.idempotencyKey),
          },
          body: JSON.stringify({
            from: o.from,
            to: [msg.to],
            subject: msg.subject,
            text: msg.text,
            ...(o.replyTo ? { reply_to: [o.replyTo] } : {}),
            tags: [{ name: 'kind', value: msg.kind.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) }],
          }),
        });
      } catch {
        // Network failure or timeout: the key makes a retry safe (the first call may have landed).
        throw new ResendError('Resend unreachable', 0, 'network');
      }
      if (res.ok) {
        const body = (await res.json().catch(() => null)) as { id?: unknown } | null;
        if (typeof body?.id !== 'string' || body.id.length === 0) {
          throw new ResendError('Resend answered without a message id', res.status, 'no_id');
        }
        return { id: body.id };
      }
      const err = (await res.json().catch(() => null)) as { name?: unknown } | null;
      const code = typeof err?.name === 'string' ? err.name.slice(0, 60) : 'unknown';
      // Only status and error name are kept: never the body, which can echo recipient data.
      const failure = new ResendError(
        `Resend rejected the email (${res.status} ${code})`,
        res.status,
        code,
      );
      if (isPermanentResend(res.status, code)) throw new PermanentEmailError(failure.message);
      throw failure;
    },
  };
}

/**
 * Only explicitly approved recipients may receive email while the real provider is in use outside
 * production (owner approval gate). Anything else is refused before any request is made.
 */
export function createAllowlistSender(inner: EmailSender, allowed: readonly string[]): EmailSender {
  const set = new Set(allowed.map((a) => a.trim().toLowerCase()).filter(Boolean));
  return {
    name: inner.name,
    send(msg) {
      if (!set.has(msg.to.trim().toLowerCase())) {
        return Promise.reject(new PermanentEmailError('recipient is not on the approved list'));
      }
      return inner.send(msg);
    },
  };
}

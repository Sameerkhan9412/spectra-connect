/**
 * Email transport contract (ADR-007, NOTIF-001). Our code renders every message; a vendor
 * adapter (Phase 6f) only transports it. Account and service email only, never marketing.
 */
export interface OutgoingEmail {
  to: string;
  subject: string;
  /** Plain-text body. Values from users are inserted as plain text, never as HTML. */
  text: string;
  /** Main link (absolute). Sign-in, verification and reset links may carry tokens. */
  url?: string;
  /** Template kind, for logs and the dev sink (no personal data). */
  kind: string;
  /** Stable key so a retried job does not send twice where the provider supports it. */
  idempotencyKey: string;
}

export interface EmailSender {
  readonly name: 'sink' | 'mock' | 'provider';
  /** Resolves with a transport reference; throws when sending failed (the caller retries). */
  send(msg: OutgoingEmail): Promise<{ id: string }>;
}

/** Thrown for errors retrying cannot fix (malformed address, rejected recipient). */
export class PermanentEmailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentEmailError';
  }
}

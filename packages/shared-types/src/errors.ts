/**
 * Stable, user-facing error codes (API_DESIGN §2). Messages are produced by the
 * presentation layer; codes never change meaning once released.
 */
export const ERROR_CODES = [
  'VALIDATION_FAILED',
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'MFA_REQUIRED',
  'REAUTH_REQUIRED',
  'NOT_FOUND',
  'CONFLICT',
  'INVALID_TRANSITION',
  'IDEMPOTENCY_KEY_REUSED',
  'RATE_LIMITED',
  'TEMPORARILY_UNAVAILABLE',
  'INSUFFICIENT_FUNDS',
  'OUTSTANDING_BALANCE',
  'SUBSCRIPTION_INACTIVE',
  'NUMBER_RESTRICTED',
  'TEMPLATE_NOT_APPROVED',
  'OUTSIDE_SERVICE_WINDOW',
  'CONSENT_MISSING',
  'CONTACT_OPTED_OUT',
  'INTERNAL',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** HTTP status for each code (SEC-001 status-code policy). */
export const ERROR_HTTP_STATUS: Readonly<Record<ErrorCode, number>> = {
  VALIDATION_FAILED: 422,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  MFA_REQUIRED: 403,
  REAUTH_REQUIRED: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  INVALID_TRANSITION: 409,
  IDEMPOTENCY_KEY_REUSED: 422,
  RATE_LIMITED: 429,
  TEMPORARILY_UNAVAILABLE: 503,
  INSUFFICIENT_FUNDS: 409,
  OUTSTANDING_BALANCE: 409,
  SUBSCRIPTION_INACTIVE: 409,
  NUMBER_RESTRICTED: 409,
  TEMPLATE_NOT_APPROVED: 409,
  OUTSIDE_SERVICE_WINDOW: 409,
  CONSENT_MISSING: 409,
  CONTACT_OPTED_OUT: 409,
  INTERNAL: 500,
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.details = details;
  }

  get httpStatus(): number {
    return ERROR_HTTP_STATUS[this.code];
  }
}

/**
 * Log redaction (SEC-008). Applied to every structured log record:
 * - secret-like keys are replaced entirely;
 * - message bodies are dropped by default;
 * - phone-number-like strings are masked (last 3 digits kept);
 * - URL query strings are removed (provider media URLs carry credentials).
 */

const SECRET_KEYS = new Set([
  'password',
  'passwordhash',
  'token',
  'accesstoken',
  'refreshtoken',
  'secret',
  'apikey',
  'apisecret',
  'cloudinaryurl',
  'authorization',
  'cookie',
  'signature',
  'otp',
  'otpcode',
  'totp',
  'recoverycodes',
  'verifytoken',
  'webhooksecret',
  'keysecret',
]);

const BODY_KEYS = new Set(['body', 'text', 'caption', 'messagebody', 'variables', 'parameters']);

const PHONE_RE = /\+?\d[\d\s-]{8,16}\d/g;
const URL_QUERY_RE = /(https?:\/\/[^\s?#"']+)\?[^\s#"']*/g;
const MAX_DEPTH = 8;

export function maskPhone(value: string): string {
  return value.replace(PHONE_RE, (match) => {
    const digits = match.replace(/\D/g, '');
    if (digits.length < 10) return match;
    return `${match.startsWith('+') ? '+' : ''}${'*'.repeat(digits.length - 3)}${digits.slice(-3)}`;
  });
}

function redactString(value: string): string {
  return maskPhone(value.replace(URL_QUERY_RE, '$1?[REDACTED]'));
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return '[TRUNCATED]';
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value !== null && typeof value === 'object') {
    if (value instanceof Error) {
      return { name: value.name, message: redactString(value.message) };
    }
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      const k = key.toLowerCase();
      if (SECRET_KEYS.has(k)) out[key] = '[REDACTED]';
      else if (BODY_KEYS.has(k)) out[key] = '[OMITTED]';
      else out[key] = redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

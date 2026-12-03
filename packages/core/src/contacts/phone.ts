import { createHmac } from 'node:crypto';
import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';

/** CRM-001: normalise to E.164 using the organization's default country. */
export function normalizePhone(
  input: string,
  defaultCountry: CountryCode = 'IN',
): { ok: true; e164: string } | { ok: false; reason: string } {
  const raw = input.trim();
  if (!raw) return { ok: false, reason: 'Phone number is missing' };
  if (raw.length > 32) return { ok: false, reason: 'Phone number is too long' };
  const parsed = parsePhoneNumberFromString(raw, defaultCountry);
  if (!parsed || !parsed.isValid()) return { ok: false, reason: 'Not a valid phone number' };
  return { ok: true, e164: parsed.number };
}

/** CRM-010: keyed hash of an E.164 number for suppression and erasure tombstones. */
export function phoneHash(key: string, e164: string): string {
  return createHmac('sha256', key).update(e164).digest('hex');
}

/** CRM-004: neutralise spreadsheet formula injection in exported cells. */
export function csvSafeCell(value: string | number | boolean | Date | null | undefined): string {
  const s =
    value === null || value === undefined
      ? ''
      : value instanceof Date
        ? value.toISOString()
        : String(value);
  const neutral = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(neutral) ? `"${neutral.replace(/"/g, '""')}"` : neutral;
}

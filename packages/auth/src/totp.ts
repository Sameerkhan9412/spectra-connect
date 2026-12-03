import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * RFC 6238 TOTP (SHA-1, 30 s step, 6 digits) used for re-authentication (AUTH-010).
 * `key` is the raw shared secret (the bytes that the otpauth URI base32-encodes).
 */
export function totpAt(key: Buffer, timeMs: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timeMs / 1000 / 30)));
  const h = createHmac('sha1', key).update(counter).digest();
  const offset = h[h.length - 1]! & 0xf;
  const code = (h.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return code.toString().padStart(6, '0');
}

/** Returns the matching time step (current or ±1 for drift), or null. Constant-time compare. */
export function matchTotpStep(key: Buffer, code: string, now = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const given = Buffer.from(code);
  for (const delta of [0, -1, 1]) {
    const t = now + delta * 30_000;
    if (timingSafeEqual(Buffer.from(totpAt(key, t)), given)) return Math.floor(t / 1000 / 30);
  }
  return null;
}

export function verifyTotp(key: Buffer, code: string, now = Date.now()): boolean {
  return matchTotpStep(key, code, now) !== null;
}

/** Decodes an RFC 4648 base32 string (as used in otpauth URIs). */
export function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of input.replace(/=+$/, '').toUpperCase()) {
    const v = alphabet.indexOf(ch);
    if (v < 0) throw new Error('invalid base32');
    bits += v.toString(2).padStart(5, '0');
  }
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
}

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * App-level encryption for provider tokens and stored webhook payloads (WA-005, SEC-006).
 * AES-256-GCM with a random 96-bit IV; the key ID travels with the ciphertext so keys can
 * rotate (old keys stay decrypt-only). Format: `v1.<keyId>.<iv>.<tag>.<ciphertext>` (base64url).
 */
export interface SecretBox {
  encrypt(plaintext: string | Buffer): string;
  decrypt(ciphertext: string): Buffer;
  decryptString(ciphertext: string): string;
}

export function createSecretBox(
  current: { id: string; key: Buffer },
  old: { id: string; key: Buffer }[] = [],
): SecretBox {
  if (current.key.length !== 32) throw new Error('encryption key must be 32 bytes');
  const keys = new Map<string, Buffer>([
    [current.id, current.key],
    ...old.map((k) => [k.id, k.key] as const),
  ]);
  const b64 = (b: Buffer) => b.toString('base64url');
  const box: SecretBox = {
    encrypt(plaintext) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', current.key, iv);
      const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      return ['v1', current.id, b64(iv), b64(cipher.getAuthTag()), b64(ct)].join('.');
    },
    decrypt(ciphertext) {
      const [v, id, iv, tag, ct] = ciphertext.split('.');
      const key = id ? keys.get(id) : undefined;
      if (v !== 'v1' || !key || !iv || !tag || ct === undefined)
        throw new Error('unreadable ciphertext');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]);
    },
    decryptString(ciphertext) {
      return box.decrypt(ciphertext).toString('utf8');
    },
  };
  return box;
}

/** Builds the box from config values (`DATA_ENCRYPTION_KEY`, `_KEY_ID`, `_OLD_KEYS`). */
export function secretBoxFromConfig(cfg: {
  key: string;
  keyId: string;
  oldKeys?: string | undefined;
}): SecretBox {
  const old = (cfg.oldKeys ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf(':');
      return { id: pair.slice(0, i), key: Buffer.from(pair.slice(i + 1), 'base64') };
    });
  return createSecretBox({ id: cfg.keyId, key: Buffer.from(cfg.key, 'base64') }, old);
}

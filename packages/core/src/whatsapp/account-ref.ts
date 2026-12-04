import type { ProviderAccountRef, ProviderName } from '@spectra/whatsapp';
import type { SecretBox } from '../secret-box';

/**
 * WA-005 (6b): the adapter reference for one connected account. The access token is decrypted
 * in memory for this call only; it is never logged, stored decrypted or returned to clients.
 */
export function providerAccountRef(
  box: SecretBox | undefined,
  providerName: ProviderName,
  acc: { wabaId: string; accessTokenEnc?: string | undefined } | null | undefined,
  phoneNumberId?: string,
): ProviderAccountRef {
  return {
    provider: providerName,
    wabaId: acc?.wabaId ?? '',
    ...(phoneNumberId ? { phoneNumberId } : {}),
    ...(box && acc?.accessTokenEnc ? { accessToken: box.decryptString(acc.accessTokenEnc) } : {}),
  };
}

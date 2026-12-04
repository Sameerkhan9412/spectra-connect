import type { ProviderAccountRef, ProviderName } from '@spectra/whatsapp';
import type { SecretBox } from '../secret-box';

/**
 * WA-005 (6b): the adapter reference for one connected account. The access token is decrypted
 * in memory for this call only; it is never logged, stored decrypted or returned to clients.
 * 6b-S06: the provider is the one the account was connected with, so an account made by the
 * mock connect flow is refused by the real adapter instead of being sent to Meta.
 * 6b-S10: a token that cannot be decrypted (e.g. a retired key) is left out; the real adapter
 * then refuses the call as NO_ACCESS_TOKEN instead of throwing out of a campaign batch.
 */
export function providerAccountRef(
  box: SecretBox | undefined,
  providerName: ProviderName,
  acc:
    | { wabaId: string; provider?: ProviderName | undefined; accessTokenEnc?: string | undefined }
    | null
    | undefined,
  phoneNumberId?: string,
): ProviderAccountRef {
  let accessToken: string | undefined;
  if (box && acc?.accessTokenEnc) {
    try {
      accessToken = box.decryptString(acc.accessTokenEnc);
    } catch {
      accessToken = undefined;
    }
  }
  return {
    provider: acc?.provider ?? providerName,
    wabaId: acc?.wabaId ?? '',
    ...(phoneNumberId ? { phoneNumberId } : {}),
    ...(accessToken ? { accessToken } : {}),
  };
}

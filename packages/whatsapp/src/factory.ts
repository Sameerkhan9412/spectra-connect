import { MetaCloudProvider, type MetaCloudOptions } from './meta-cloud';
import { MockWhatsAppProvider } from './mock';
import type { ProviderName, WhatsAppProvider } from './types';

/**
 * Adapter selection per environment (WA-001). `meta-cloud` is the official Cloud API adapter
 * (6b). The configuration only allows it with LIVE_SENDING_ENABLED=true (BR-024) and, outside
 * production, a recipient allowlist; live use needs the owner's approval (D-069, Phase 6g).
 */
export function createWhatsAppProvider(
  name: ProviderName,
  opts: { seed?: string; meta?: MetaCloudOptions } = {},
): WhatsAppProvider {
  if (name === 'mock') return new MockWhatsAppProvider(opts.seed);
  if (name === 'meta-cloud') {
    if (!opts.meta) throw new Error('meta-cloud needs its options (Graph version, allowlist)');
    return new MetaCloudProvider(opts.meta);
  }
  throw new Error('Unknown WhatsApp provider');
}

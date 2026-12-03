import { MockWhatsAppProvider } from './mock';
import type { ProviderName, WhatsAppProvider } from './types';

/**
 * Adapter selection per environment (WA-001). The `meta-cloud` adapter (Graph API over fetch)
 * is not built yet: real sends need the owner's explicit approval, PG-1 and LIVE_SENDING_ENABLED
 * (BR-024). Until then asking for it fails loudly instead of silently falling back to the mock.
 */
export function createWhatsAppProvider(name: ProviderName, seed?: string): WhatsAppProvider {
  if (name === 'mock') return new MockWhatsAppProvider(seed);
  throw new Error('The meta-cloud adapter is not available yet (live sending is approval-gated)');
}

import type { ErrorClass } from './types';

/**
 * WA-012: provider error → normalised class. Only 130429 (throughput) is VERIFIED
 * (PROVIDER_FACTS M10); the other codes follow Meta's error-code reference [VERIFY before
 * live use]. Unknown codes default by HTTP status, never to "retry forever".
 */
export const META_ERROR_CLASSES: Readonly<Record<string, ErrorClass>> = Object.freeze({
  '130429': 'retryable', // throughput exceeded (VERIFIED, M10): back off, do not fail
  '131056': 'retryable', // pair rate limit [VERIFY]
  '131048': 'policy', // spam rate limit [VERIFY]
  '131047': 'policy', // re-engagement: outside the customer service window [VERIFY]
  '131026': 'non_retryable', // message undeliverable [VERIFY]
  '131051': 'non_retryable', // unsupported message type [VERIFY]
  '132000': 'non_retryable', // template parameter count mismatch [VERIFY]
  '132001': 'non_retryable', // template does not exist [VERIFY]
  '132015': 'policy', // template paused [VERIFY]
  '132016': 'policy', // template disabled [VERIFY]
  '368': 'policy', // temporarily blocked for policy violations [VERIFY]
  '190': 'auth', // access token expired or invalid [VERIFY]
  '131000': 'retryable', // generic internal error [VERIFY]
});

export function classifyProviderError(input: {
  code?: string | number;
  httpStatus?: number;
  timedOut?: boolean;
  connectionReset?: boolean;
}): ErrorClass {
  // A timeout or reset after the request left us may mean it was accepted (LLD §8).
  if (input.timedOut || input.connectionReset) return 'ambiguous';
  if (input.code !== undefined) {
    const known = META_ERROR_CLASSES[String(input.code)];
    if (known) return known;
  }
  if (input.httpStatus === 401 || input.httpStatus === 403) return 'auth';
  if (input.httpStatus === 429) return 'retryable';
  if (input.httpStatus !== undefined && input.httpStatus >= 500) return 'retryable';
  return 'non_retryable';
}

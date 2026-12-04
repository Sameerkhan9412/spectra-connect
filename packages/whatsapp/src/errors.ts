import type { ErrorClass } from './types';

/**
 * WA-012: provider error → normalised class. Codes from Meta's Cloud API error-code reference
 * (developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes),
 * retrieved 04-12-2026 (PROVIDER_FACTS M21). Classes:
 * - `retryable`: transient, back off and try again (throughput, temporary unavailability);
 * - `policy`: refused by a rule or the recipient's state; retrying soon will not help;
 * - `auth`: token or permission problem; operators must act;
 * - `non_retryable`: the request itself is wrong or the recipient cannot receive it.
 * Unknown codes fall back by HTTP status and never mean "retry forever".
 */
export const META_ERROR_CLASSES: Readonly<Record<string, ErrorClass>> = Object.freeze({
  // Authorization
  '0': 'auth', // AuthException
  '3': 'auth', // API method: capability or permission
  '10': 'auth', // permission denied
  '190': 'auth', // access token expired or invalid
  // 200-299 (permission) are handled as a range in classifyProviderError
  // Integrity
  '368': 'policy', // temporarily blocked for policy violations
  '130497': 'policy', // business account restricted from messaging users in this country
  '131031': 'policy', // business account locked
  // Throttling
  '4': 'retryable', // app reached its API call rate limit
  '80007': 'retryable', // business account reached its rate limit
  '130429': 'retryable', // throughput exceeded (M10)
  '131048': 'policy', // spam rate limit: too many messages refused as spam
  '131056': 'retryable', // pair rate limit: too many messages to one user, wait
  '133016': 'non_retryable', // registration/deregistration rate limit (not a send)
  '131064': 'policy', // messaging limit reached after template classification violations
  // Other
  '1': 'retryable', // API unknown (temporary)
  '2': 'retryable', // API service temporarily unavailable
  '33': 'non_retryable', // business phone number deleted
  '100': 'non_retryable', // invalid parameter
  '130403': 'policy', // this business has blocked the user
  '130472': 'non_retryable', // not sent as part of a Meta experiment
  '131000': 'retryable', // something went wrong (retry)
  '131005': 'auth', // permission not granted or removed
  '131008': 'non_retryable', // required parameter missing
  '131009': 'non_retryable', // parameter value invalid
  '131016': 'retryable', // service temporarily unavailable
  '131021': 'non_retryable', // recipient is the sender
  '131026': 'non_retryable', // message undeliverable
  '131037': 'policy', // no approved display name
  '131042': 'policy', // payment method problem
  '131045': 'policy', // phone number registration error
  '131047': 'policy', // more than 24 h since the user replied: send a template
  '131049': 'policy', // healthy-ecosystem limit: not delivered, do not retry within 24 h
  '131050': 'policy', // user stopped marketing messages: do not retry
  '131051': 'non_retryable', // unsupported message type
  '131052': 'non_retryable', // media download error (inbound)
  '131053': 'non_retryable', // media upload error
  '131057': 'retryable', // account in maintenance (e.g. throughput upgrade): wait
  '131063': 'policy', // marketing templates disabled for this configuration
  '132000': 'non_retryable', // template parameter count mismatch
  '132001': 'non_retryable', // template does not exist (name or language)
  '132005': 'non_retryable', // translated text too long
  '132007': 'policy', // template content violates a WhatsApp policy
  '132012': 'non_retryable', // parameter values formatted incorrectly
  '132015': 'policy', // template paused (low quality)
  '132016': 'policy', // template disabled
  '132068': 'policy', // flow blocked
  '132069': 'policy', // flow throttled
  '133000': 'non_retryable', // previous deregistration failed
  '133004': 'retryable', // server temporarily unavailable
  '133005': 'non_retryable', // two-step verification PIN incorrect
  '133006': 'non_retryable', // number must be verified before registering
  '133008': 'non_retryable', // too many PIN guesses
  '133009': 'non_retryable', // PIN entered too quickly
  '133010': 'non_retryable', // number not registered on the platform
  '133015': 'non_retryable', // number recently deleted; deletion not complete
  '134011': 'policy', // WhatsApp Payments terms not accepted
  '135000': 'non_retryable', // unknown error with the request parameters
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
    const code = String(input.code);
    const known = META_ERROR_CLASSES[code];
    if (known) return known;
    const n = Number(code);
    if (Number.isInteger(n) && n >= 200 && n <= 299) return 'auth'; // permission errors
  }
  if (input.httpStatus === 401 || input.httpStatus === 403) return 'auth';
  if (input.httpStatus === 429) return 'retryable';
  if (input.httpStatus !== undefined && input.httpStatus >= 500) return 'retryable';
  return 'non_retryable';
}

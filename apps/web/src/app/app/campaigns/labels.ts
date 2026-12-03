/** Campaign state labels and tones (UX_SPEC state table). */
export const CAMPAIGN_LABEL: Record<
  string,
  { label: string; tone: 'neutral' | 'success' | 'warning' | 'danger' | 'info' | 'brand' }
> = {
  draft: { label: 'Draft', tone: 'neutral' },
  pending_approval: { label: 'Waiting for approval', tone: 'warning' },
  approved: { label: 'Approved', tone: 'info' },
  scheduled: { label: 'Scheduled', tone: 'info' },
  running: { label: 'Sending', tone: 'brand' },
  paused: { label: 'Paused', tone: 'warning' },
  completed: { label: 'Completed, settling charges', tone: 'success' },
  cancelled: { label: 'Cancelled, settling charges', tone: 'neutral' },
  failed: { label: 'Failed', tone: 'danger' },
  failed_insufficient_funds: { label: 'Not started: insufficient balance', tone: 'danger' },
  failed_missed: { label: 'Not started: missed start time', tone: 'danger' },
  financially_closed: { label: 'Closed', tone: 'success' },
};

export const PAUSE_REASON: Record<string, string> = {
  paused_by_user: 'Paused by a team member.',
  subscription_inactive: 'Paused: the subscription does not allow sending.',
  outstanding_balance: 'Paused: an amount is owed. Recharge to clear it.',
  number_unavailable: 'Paused: the WhatsApp number is disconnected or restricted.',
  template_not_approved: 'Paused: the template is no longer approved.',
  template_category_changed:
    'Paused: WhatsApp changed the template category. Resuming re-prices the remaining messages and re-checks consent.',
  repricing_needs_funds: 'Paused: re-pricing needs more balance. Recharge, then resume.',
  high_failure_rate: 'Paused: too many messages failed.',
  org_suspended: 'Paused: the organization is suspended.',
  blocked: 'The campaign could not start.',
};

export const EXCLUSION_LABEL: Record<string, string> = {
  no_consent: 'No consent for this message type',
  opted_out: 'Opted out',
  suppressed: 'Suppressed',
  invalid_number: 'Invalid number',
  duplicate: 'Selected more than once',
  missing_variable: 'Missing variable (no fallback)',
  erased: 'Contact erased',
  no_price: 'No price for this country',
  cancelled: 'Not sent (campaign cancelled)',
  provider_rejected: 'Rejected by WhatsApp',
};

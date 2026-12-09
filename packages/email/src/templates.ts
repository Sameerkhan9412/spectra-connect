/**
 * Notification texts (NOTIF-001/002). One catalogue feeds both the in-app notification centre
 * and email. Inputs are strings from our own records; they are inserted as plain text and
 * trimmed, never interpreted as HTML or used to build links. Links are app-relative paths
 * chosen here, never taken from the payload.
 */
export interface NoticeText {
  title: string;
  body: string;
  /** App-relative path (starts with `/`). */
  link: string;
}

type Data = Readonly<Record<string, string | undefined>>;

/** Control characters (line breaks included) become spaces, so values cannot add lines. */
const clean = (v: string | undefined, max = 200) =>
  Array.from(v ?? '', (ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return c < 0x20 || c === 0x7f ? ' ' : ch;
  })
    .join('')
    .trim()
    .slice(0, max);

/** Whole paise (string of digits) as Indian rupees, e.g. "₹1,23,456.78". */
export function formatPaise(paise: string | undefined): string {
  if (!paise || !/^-?\d{1,18}$/.test(paise)) return '';
  const n = BigInt(paise);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const rupees = (abs / 100n).toLocaleString('en-IN');
  const p = (abs % 100n).toString().padStart(2, '0');
  return `${neg ? '-' : ''}₹${rupees}.${p}`;
}

const SUBSCRIPTION: Record<string, string> = {
  active: 'Your subscription is active.',
  past_due: 'Your subscription payment is overdue. Pay now to avoid suspension.',
  suspended: 'Your subscription is suspended. Sending is paused until it is paid.',
  cancelled: 'Your subscription has been cancelled.',
  pending_payment: 'Your subscription is waiting for payment.',
};

const FUNDS_SUBJECTS = new Set(['campaign messages', 'messages', 'a refund']);
const fundsSubject = (v: string | undefined) => (v && FUNDS_SUBJECTS.has(v) ? v : 'a transaction');

const CATALOGUE: Record<string, (d: Data) => NoticeText> = {
  low_balance: (d) => ({
    title: 'Wallet balance is low',
    body: `Your available balance is ${formatPaise(d.availablePaise) || 'below your alert level'}. Recharge to keep campaigns and replies running.`,
    link: '/app/billing',
  }),
  recharge_credited: () => ({
    title: 'Payment received',
    body: 'Your wallet recharge was credited.',
    link: '/app/billing',
  }),
  subscription_credited: () => ({
    title: 'Subscription payment received',
    body: 'Your subscription payment was received.',
    link: '/app/billing',
  }),
  subscription_state: (d) => ({
    title: 'Subscription update',
    body: SUBSCRIPTION[clean(d.state, 40)] ?? 'Your subscription status changed.',
    link: '/app/billing',
  }),
  subscription_renewal_reminder: (d) => ({
    title: 'Subscription renews soon',
    body: `Your subscription renews in ${clean(d.days, 4) || 'a few'} day(s). Make sure your payment method or wallet is ready.`,
    link: '/app/billing',
  }),
  campaign_completed: (d) => ({
    title: 'Campaign finished',
    body: `The campaign "${clean(d.name, 120) || 'Untitled'}" has finished sending.`,
    link:
      d.campaignId && /^[a-f0-9]{24}$/.test(d.campaignId)
        ? `/app/campaigns/${d.campaignId}`
        : '/app/campaigns',
  }),
  campaign_paused: (d) => ({
    title: 'Campaign paused',
    body: `A campaign was paused automatically (${clean(d.reason, 80) || 'see the campaign for details'}).`,
    link: '/app/campaigns',
  }),
  campaign_start_failed: (d) => ({
    title: 'Scheduled campaign did not start',
    body:
      d.code === 'PRICE_INCREASED'
        ? 'A scheduled campaign was paused because its cost rose above the amount you authorized. Review the new cost and resume it to approve.'
        : d.code === 'COST_APPROVAL_REQUIRED'
          ? 'A scheduled campaign is waiting for you to approve its current cost. Review it and resume the campaign to start.'
          : `A scheduled campaign could not start (${clean(d.code, 60) || 'see the campaign for details'}).`,
    link: '/app/campaigns',
  }),
  price_change: (d) => {
    const lines = (d.rows ?? '')
      .split(';')
      .filter(Boolean)
      .slice(0, 20)
      .map((r) => {
        const [category = '', market = '', now = '', next = ''] = r.split(':');
        const cur = /^[0-9]{1,15}$/.test(now) ? formatPaise(now) : 'not priced';
        const nxt = /^[0-9]{1,15}$/.test(next)
          ? `${formatPaise(next)} per message`
          : 'no longer offered';
        return `${clean(category, 20)} (${clean(market, 8)}): ${cur} -> ${nxt}`;
      });
    const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(d.effectiveFrom ?? '')
      ? `${d.effectiveFrom!.slice(0, 16).replace('T', ' ')} UTC`
      : 'the date shown in the app';
    return {
      title: `Message prices change on ${at}`,
      body: [
        `${d.urgent === 'yes' ? 'Urgent change required by the provider. ' : ''}From ${at}:`,
        ...lines,
        `Reason: ${clean(d.reason, 300) || 'not given'}.`,
        'Messages already reserved keep their price; nothing is billed retroactively.',
      ].join(' '),
      link: '/app/billing',
    };
  },
  campaign_auto_cancel_notice: () => ({
    title: 'Paused campaign will be cancelled',
    body: 'A campaign has been paused for a long time and will be cancelled in 48 hours unless it is resumed.',
    link: '/app/campaigns',
  }),
  owner_notice: (d) => ({
    title: clean(d.subject, 120) || 'Account notice',
    body: clean(d.text, 1000),
    link: '/app',
  }),
  mfa_enabled: () => ({
    title: 'Two-factor authentication turned on',
    body: 'Two-factor authentication is now on for your account. If this was not you, contact support immediately.',
    link: '/account/security',
  }),
  mfa_disabled: () => ({
    title: 'Two-factor authentication turned off',
    body: 'Two-factor authentication was turned off for your account. If this was not you, change your password and contact support immediately.',
    link: '/account/security',
  }),
  backup_codes_regenerated: () => ({
    title: 'New backup codes created',
    body: 'New two-factor backup codes were created for your account; the old ones no longer work. If this was not you, contact support immediately.',
    link: '/account/security',
  }),
  mfa_recovery_requested: () => ({
    title: 'Two-factor reset requested',
    body: 'Our support team received a request to reset two-factor authentication on your account. Nothing changes until a second administrator approves it, and then only after a waiting period. If you did not ask for this, sign in and cancel it from Account security, or contact support.',
    link: '/account/security',
  }),
  mfa_recovery_scheduled: (d) => ({
    title: 'Two-factor reset approved',
    body: `A two-factor reset for your account was approved and takes effect at ${clean(d.effectiveAt, 40)} (UTC). If you did not ask for this, sign in and cancel it from Account security, or contact support.`,
    link: '/account/security',
  }),
  mfa_recovery_completed: () => ({
    title: 'Two-factor authentication was reset',
    body: 'Two-factor authentication on your account was reset by support. All your sessions were signed out and your old backup codes no longer work. Sign in and set up two-factor authentication again before you continue.',
    link: '/mfa/setup',
  }),
  mfa_recovery_cancelled: () => ({
    title: 'Two-factor reset cancelled',
    body: 'The request to reset two-factor authentication on your account was cancelled. Nothing was changed.',
    link: '/account/security',
  }),
  // D-078: held funds. No amounts or provider details: the billing page shows them to the roles
  // that may see them.
  funds_held_long: (d) => ({
    title: 'Funds are held longer than usual',
    body: `An amount for ${fundsSubject(d.subject)} is still held while we confirm the outcome. It cannot be spent until then. Open Billing to see what is held and why.`,
    link: '/app/billing',
  }),
  funds_investigation: (d) => ({
    title: 'We are checking a held amount',
    body: `We started a check on an amount held for ${fundsSubject(d.subject)}. Nothing is charged until the outcome is confirmed. Open Billing for the current status.`,
    link: '/app/billing',
  }),
  funds_charged: (d) => ({
    title: 'A held amount was charged',
    body: `An amount that was held for ${fundsSubject(d.subject)} has now been charged. Open Billing to see the ledger entry.`,
    link: '/app/billing',
  }),
  funds_released: (d) => ({
    title: 'A held amount was released',
    body: `An amount that was held for ${fundsSubject(d.subject)} is back in your available balance. Open Billing to see the ledger entry.`,
    link: '/app/billing',
  }),
  discrepancy_resolved: (d) => ({
    title: 'A billing difference was resolved',
    body: `A difference we found on ${fundsSubject(d.subject)} has been resolved from the payment provider's records. Open Billing to see the ledger entries.`,
    link: '/app/billing',
  }),
  admin_decision_pending: (d) => ({
    title: 'A money decision is waiting for approval',
    body: `A second administrator is needed to approve a decision (${clean(d.ticketRef, 80) || 'no ticket'}).`,
    link: '/admin/cases',
  }),
  admin_refund_escalated: (d) => ({
    title: d.priority === 'high' ? 'High priority: refund unresolved' : 'Refund unresolved',
    body: `Refund ${clean(d.refundId, 30)} has been unresolved for more than ${clean(d.hours, 6)} hours. Open the reconciliation cases.`,
    link: '/admin/cases',
  }),
  adjustment_expired: (d) => ({
    title: 'Wallet adjustment request expired',
    body: `A pending wallet adjustment (${clean(d.ticketRef, 80) || 'no ticket'}, ${formatPaise(d.amountPaise)}) expired without a decision. Nothing was applied.`,
    link: '/admin/billing',
  }),
};

/** The text for a notification kind. Unknown kinds get a neutral notice (never the raw payload). */
export function noticeText(kind: string, data: Data = {}): NoticeText {
  const make = CATALOGUE[kind];
  if (make) return make(data);
  return { title: 'Account notice', body: 'There is an update on your account.', link: '/app' };
}

export const NOTICE_KINDS = Object.keys(CATALOGUE);

/** Email rendering of a notice: subject with the brand, body with the absolute link. */
export function renderNoticeEmail(
  notice: NoticeText,
  opts: { brand: string; baseUrl: string },
): { subject: string; text: string; url: string } {
  const url = new URL(notice.link, opts.baseUrl).toString();
  return {
    subject: `${notice.title} | ${opts.brand}`.replace(/[\r\n]+/g, ' '),
    text: `${notice.body}\n\n${url}\n\nThis is an account notification from ${opts.brand}.`,
    url,
  };
}

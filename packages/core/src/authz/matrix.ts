import type { Role } from './roles';

/**
 * PERMISSION_MATRIX.md encoded as data (single source for the server policy, UI
 * navigation and the generated permission tests, SEC-010 / TEST-001).
 *   Y = allowed · N = denied · C = allowed only if the named constraint passes.
 * Column order: OWN, ADM, MKT, SUP, DEV, BIL.
 */
type Cell = 'Y' | 'N' | `C:${string}`;
type Row = readonly [Cell, Cell, Cell, Cell, Cell, Cell];

const M = {
  // Organization
  'org.view': ['Y', 'Y', 'Y', 'Y', 'Y', 'Y'],
  'org.edit': ['Y', 'Y', 'N', 'N', 'N', 'N'],
  'org.delete': ['Y', 'N', 'N', 'N', 'N', 'N'],
  'org.transfer_ownership': ['Y', 'N', 'N', 'N', 'N', 'N'],
  'org.security_policy': ['Y', 'N', 'N', 'N', 'N', 'N'],
  'org.compliance_settings': ['Y', 'Y', 'N', 'N', 'N', 'N'],
  'org.data_export': ['Y', 'N', 'N', 'N', 'N', 'N'],
  // Members
  'members.view': ['Y', 'Y', 'Y', 'Y', 'Y', 'Y'],
  'members.manage': ['Y', 'C:manageable_role', 'N', 'N', 'N', 'N'],
  'members.reset_mfa': ['Y', 'N', 'N', 'N', 'N', 'N'],
  // Custom fields
  'custom_fields.create': ['Y', 'Y', 'Y', 'N', 'N', 'N'],
  'custom_fields.delete': ['Y', 'Y', 'N', 'N', 'N', 'N'],
  // WhatsApp
  'whatsapp.view': ['Y', 'Y', 'Y', 'Y', 'Y', 'Y'],
  'whatsapp.manage': ['Y', 'Y', 'N', 'N', 'N', 'N'],
  // Contacts
  'contacts.view': ['Y', 'Y', 'Y', 'C:contact_in_conversation', 'N', 'N'],
  'contacts.edit': ['Y', 'Y', 'Y', 'C:contact_in_conversation', 'N', 'N'],
  'contacts.import': ['Y', 'Y', 'Y', 'N', 'N', 'N'],
  'contacts.export': ['Y', 'Y', 'C:marketer_export_enabled', 'N', 'N', 'N'],
  'contacts.record_consent': ['Y', 'Y', 'Y', 'C:customer_stated_consent', 'N', 'N'],
  'contacts.record_opt_out': ['Y', 'Y', 'Y', 'Y', 'N', 'N'],
  'contacts.erase': ['Y', 'Y', 'N', 'N', 'N', 'N'],
  // Templates
  'templates.view': ['Y', 'Y', 'Y', 'Y', 'Y', 'N'],
  'templates.manage': ['Y', 'Y', 'Y', 'N', 'N', 'N'],
  // Campaigns
  'campaigns.view': ['Y', 'Y', 'Y', 'N', 'N', 'Y'],
  'campaigns.edit': ['Y', 'Y', 'Y', 'N', 'N', 'N'],
  'campaigns.approve': ['Y', 'Y', 'N', 'N', 'N', 'N'],
  'campaigns.launch': ['Y', 'Y', 'C:approved_or_approval_off', 'N', 'N', 'N'],
  // Inbox
  'inbox.view': ['Y', 'Y', 'N', 'Y', 'N', 'N'],
  'inbox.reply': ['Y', 'Y', 'N', 'Y', 'N', 'N'],
  'inbox.assign_others': ['Y', 'Y', 'N', 'C:self_assign_only', 'N', 'N'],
  'inbox.notes_resolve': ['Y', 'Y', 'N', 'Y', 'N', 'N'],
  'inbox.quick_replies_manage': ['Y', 'Y', 'N', 'N', 'N', 'N'],
  'messages.send_single': ['Y', 'Y', 'Y', 'C:contact_in_conversation', 'N', 'N'],
  // Media
  'media.view': ['Y', 'Y', 'Y', 'C:conversation_attachment', 'N', 'N'],
  'media.upload': ['Y', 'Y', 'Y', 'Y', 'N', 'N'],
  'media.delete': ['Y', 'Y', 'C:own_upload', 'N', 'N', 'N'],
  // Wallet & billing
  'wallet.view_balance': ['Y', 'Y', 'Y', 'N', 'Y', 'Y'],
  'wallet.view_ledger': ['Y', 'Y', 'N', 'N', 'N', 'Y'],
  'wallet.recharge': ['Y', 'N', 'N', 'N', 'N', 'Y'],
  'wallet.request_refund': ['Y', 'N', 'N', 'N', 'N', 'Y'],
  'wallet.low_balance_threshold': ['Y', 'N', 'N', 'N', 'N', 'Y'],
  'subscription.view': ['Y', 'Y', 'N', 'N', 'N', 'Y'],
  'subscription.pay': ['Y', 'N', 'N', 'N', 'N', 'Y'],
  'subscription.cancel': ['Y', 'N', 'N', 'N', 'N', 'N'],
  // Reports & audit
  'reports.view': ['Y', 'Y', 'Y', 'C:inbox_metrics_only', 'N', 'Y'],
  'reports.export': ['Y', 'Y', 'Y', 'N', 'N', 'C:spend_reports_only'],
  'audit.view': ['Y', 'Y', 'N', 'N', 'N', 'N'],
  // Release 2
  'automations.view': ['Y', 'Y', 'Y', 'Y', 'Y', 'N'],
  'automations.manage': ['Y', 'Y', 'Y', 'N', 'N', 'N'],
  'api_keys.manage': ['Y', 'Y', 'N', 'N', 'Y', 'N'],
  'webhooks.manage': ['Y', 'Y', 'N', 'N', 'Y', 'N'],
  'api_docs.view': ['Y', 'Y', 'Y', 'N', 'Y', 'N'],
} as const satisfies Record<string, Row>;

export type Action = keyof typeof M;
export const ACTIONS = Object.keys(M) as Action[];

const ORDER: readonly Role[] = [
  'organization_owner',
  'organization_admin',
  'marketer',
  'support_agent',
  'developer',
  'billing_manager',
];

export type Decision = { kind: 'allow' } | { kind: 'deny' } | { kind: 'constraint'; name: string };

export function decide(role: Role, action: Action): Decision {
  const cell = M[action][ORDER.indexOf(role)] as Cell;
  if (cell === 'Y') return { kind: 'allow' };
  if (cell === 'N') return { kind: 'deny' };
  return { kind: 'constraint', name: cell.slice(2) };
}

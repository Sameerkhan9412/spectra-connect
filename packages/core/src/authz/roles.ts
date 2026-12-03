export const ROLES = [
  'organization_owner',
  'organization_admin',
  'marketer',
  'support_agent',
  'developer',
  'billing_manager',
] as const;

export type Role = (typeof ROLES)[number];

/** Roles that must have verified MFA in the current session (AUTH-004). */
export const MFA_REQUIRED_ROLES: ReadonlySet<Role> = new Set([
  'organization_owner',
  'organization_admin',
  'billing_manager',
  'developer',
]);

/** Roles whose grant needs re-authentication (AUTH-010). */
export const REAUTH_TO_GRANT: ReadonlySet<Role> = new Set([
  'organization_owner',
  'organization_admin',
  'billing_manager',
  'developer',
]);

/**
 * Who may grant / suspend / remove which roles (TEN-004, D-025, CR-001 NF-10).
 * Owners manage everyone; admins only marketers and support agents; nobody else manages members.
 */
export function manageableRoles(actorRole: Role): ReadonlySet<Role> {
  switch (actorRole) {
    case 'organization_owner':
      return new Set(ROLES);
    case 'organization_admin':
      return new Set<Role>(['marketer', 'support_agent']);
    default:
      return new Set<Role>();
  }
}

import type { IdentityDirectory } from '../notifications/service';

/**
 * Identity-store operations the admin console needs for owner two-factor recovery (AUTH-012).
 * The app implements them on the auth collections; admins never read passwords, two-factor
 * secrets or backup codes through this interface.
 */
export interface IdentityAdmin extends IdentityDirectory {
  findUserByEmail(email: string): Promise<{
    userId: string;
    emailVerified: boolean;
    mfaEnabled: boolean;
  } | null>;
  /**
   * Removes the user's two-factor secret and backup codes, signs out every session, voids
   * pending password-reset links and requires two-factor enrolment at next sign-in. Idempotent
   * per recovery: a retry after success changes nothing (a new enrolment is never undone).
   */
  resetMfaForRecovery(userId: string, recoveryId: string): Promise<void>;
}

# Runbook: Two-Factor Recovery (AUTH-012, D-059)

| Field | Value |
|---|---|
| Owner | Platform support lead (CONFIRM WITH CLIENT) |
| Applies to | Organization owners who lost both their authenticator and their backup codes |
| Status | PROVISIONAL. The identity-check standards below need client and legal confirmation (NEEDS LEGAL REVIEW) |

## 1. Who recovers whom

| Person who lost two-factor | Path |
|---|---|
| A member (admin, marketer, agent, developer, billing manager) | Uses a backup code first. Otherwise their **organization owner** manages their access (removing and re-inviting them, TEN-004). Platform support does not reset members |
| An organization owner | Uses a backup code first. Otherwise this procedure (section 2) |
| A platform administrator | Emergency procedure only (section 4) |

Administrators never ask for, see or record a password, two-factor secret or backup code. The console cannot show them.

## 2. Standard procedure (owner)

1. **Open a support ticket.** Record how the request arrived. Never act on a request that only arrived by phone or chat.
2. **Verify identity with at least two different checks, at least one of them strong.** The console enforces this.

   | Check | Strength | How |
   |---|---|---|
   | `video_id_match` | Strong | Live video call. Compare a government photo ID with the person on camera, and the name with the owner and organization records. Note the ID type and last 4 characters only in the ticket |
   | `business_document` | Strong | Business registration or GST document whose legal name and details match the organization on file. Obtained through the ticket portal, not by email reply |
   | `payment_record` | Supporting | The person states the date, amount and reference of a recent payment. Compare with the billing records in the console |
   | `registered_phone_callback` | Supporting | Call the number **already on file**, never a number the caller gives |
   | `registered_email` | Supporting | Confirmation from the registered address. **Never enough alone**: a lost or compromised mailbox is a common takeover path |

   Keep all evidence in the ticket system, with restricted access and retention per policy (NEEDS LEGAL REVIEW). The console stores only the ticket attachment reference.
3. **Open the request** in Admin → Account recovery, with the email, ticket, evidence reference, the checks done and a reason. This needs re-authentication.
   - The owner is emailed immediately at the registered address.
   - Every ineligible email gets the same "no eligible owner" answer: unknown, not an owner, an administrator, your own account, or no two-factor. Each miss is audited with a masked address.
   - Limits:
     - one open request per person;
     - per person within 30 days (PLACEHOLDER):
       - no new request after a completed reset;
       - no new request after the owner cancelled one (escalate first);
       - at most 3 requests, whatever their outcome;
     - per administrator per 24 hours (PLACEHOLDER): at most 3 requests and at most 5 unmatched lookups.
   - Every refusal at a limit is audited and logged as an abuse signal.
4. **Second administrator.** A different administrator reviews the ticket evidence independently and approves or rejects within 24 hours. Without a decision in that time, the request expires.
5. **Waiting period.** After approval, the reset takes effect after 24 hours (`MFA_RECOVERY_DELAY_HOURS`; configuration refuses less outside development). The owner is emailed with the time.
   - **The owner can cancel** from Account security if they did not ask for it. This needs their password, and their code if they still have one, so a stolen signed-in phone alone cannot block a genuine recovery.
   - Any administrator can cancel too.
6. **Reset.** At the effective time the worker:
   - removes the two-factor secret and backup codes;
   - signs out every session;
   - voids pending password-reset links;
   - marks the account as requiring enrolment.

   The reset is cancelled instead if, by then, the person is no longer an owner, has become a platform admin, or either approving administrator is no longer active. Once the reset has started, it can no longer be cancelled; it completes and is audited.
7. **Re-enrolment.** On next sign-in, password only, the person must set up two-factor authentication before using any organization, whatever their role. The owner is emailed that the reset happened.
8. **Close the ticket**, with a link to the audit entries:
   - `mfa_recovery.requested`, `.approved` and `.completed` in the platform audit log;
   - the same entries in each organization the person owns.

## 3. Abuse monitoring

- **Watch:**
  - "limit hits in 24 h" on the Account recovery page;
  - `mfa recovery limit hit` and `mfa recovery cancelled by its owner` warnings in the logs.
- **When an owner cancels a request**, treat it as a possible social-engineering attempt:
  - review the ticket;
  - check whether the requester's identity documents were forged;
  - consider an incident (SECURITY_INCIDENT runbook, Phase 9).
- **Review all recoveries monthly**, using the platform audit log filtered by `mfa_recovery.*`.

## 4. Emergency procedure (kept separate)

Use this only when the standard procedure cannot run. It needs server access and is itself audited.

**A. Only one platform administrator is available.**
- A second administrator must be appointed first:
  - `pnpm --filter @spectra/worker admin:grant -- <email> --reason "<ticket>"`, run by someone with production server access;
  - the new administrator needs a verified email and two-factor authentication.
- Then follow section 2. Never approve your own request; the system refuses it.

**B. A platform administrator lost two-factor.**
1. Revoke their admin rights: `admin:grant -- <email> --revoke --reason "<ticket>"`. This also revokes their open support grants.
2. Verify their identity in person or on video with two administrators present (two strong checks).
3. Two people with server access then reset the person's two-factor from the server console in one recorded session (screen recording kept with the ticket). The procedure script is **not built yet** (planned for Phase 9 with the deployment runbooks; until then, escalate to the engineering lead).
4. After enrolment, grant admin rights again with a new ticket.

**C. Suspected account takeover through recovery.** Act immediately:
1. Cancel any open recovery.
2. Suspend the organization if customer data is at risk.
3. Revoke the person's sessions through a password reset.
4. Open a security incident.
5. Notify the owner through a second channel already on file.

## 5. References

- Code:
  - `packages/core/src/admin/mfa-recovery.ts`
  - `packages/auth/src/identity.ts`
  - `apps/web/src/app/admin/recovery/page.tsx`
- Tests:
  - `packages/core/src/admin/admin.integration.test.ts` ("6a owner two-factor recovery")
  - `packages/auth/src/identity.integration.test.ts`
  - `apps/web/e2e/phase6a.spec.ts`

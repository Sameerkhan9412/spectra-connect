# Role and Permission Matrix

| Field | Value |
|---|---|
| Version | 1.0 |
| Date | 02-12-2026 |
| Status | Approved at Gate 1 (02-12-2026, D-025) |
| Requirements | SEC-001, SEC-010, TEN-004 |

**Rules**
- Deny by default. Authorization is enforced server-side for every request, job and socket event. UI hiding is cosmetic only.
- Every tenant permission applies **only within the user's active organization**.
- Status codes (SEC-001): 401 unauthenticated; 404 for objects outside the tenant or not visible to the role; 403 for a visible resource where the action is forbidden.
- Nobody can change their own role (TEN-004).
- `platform_super_admin` has **no implicit tenant permissions**. Platform actions use the separate admin area (ADMIN-001). There is no impersonation (ADMIN-009).
- Feature flags and plan limits can further restrict, but never grant (PLAT-002).
- MFA is required for: super admin, owner, admin, billing manager, developer (AUTH-004).

**Legend:** ✅ allowed · 👁 view only · ⚙ allowed with constraint (see note) · ❌ denied
**Role columns:** OWN = organization_owner · ADM = organization_admin · MKT = marketer · SUP = support_agent · DEV = developer · BIL = billing_manager

## Tenant permissions

| Resource / action | OWN | ADM | MKT | SUP | DEV | BIL | Notes |
|---|---|---|---|---|---|---|---|
| **Organization** view settings | ✅ | ✅ | 👁 | 👁 | 👁 | 👁 | |
| Edit settings, branding, business hours | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | |
| Delete organization / transfer ownership | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | Re-auth (AUTH-010) |
| **Members** view list | ✅ | ✅ | 👁 | 👁 | 👁 | 👁 | |
| Invite / change role / suspend / remove | ✅ | ⚙ | ❌ | ❌ | ❌ | ❌ | ⚙ Admin: invite, change, suspend and remove MKT/SUP members only. Only owners grant, suspend or remove ADM/BIL/DEV and grant a second owner, with re-auth (TEN-004) |
| Org security policy (require MFA for all) | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | |
| Opt-out/opt-in keyword configuration | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | |
| Campaign-approval setting | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | |
| Custom field definitions | ✅ | ✅ | ⚙ | ❌ | ❌ | ❌ | ⚙ Marketer: create; delete only by OWN/ADM |
| Tenant data export (PRIV-005) | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | Re-auth |
| Own profile, password, MFA, sessions | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | Email change per AUTH-011 |
| Reset another member's MFA (AUTH-012) | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | Owner's own MFA: super admin procedure |
| **WhatsApp** view connection & health | ✅ | ✅ | 👁 | 👁 | 👁 | 👁 | |
| Connect / disconnect / reconnect number | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | Re-auth for disconnect |
| **Contacts** view & search | ✅ | ✅ | ✅ | ⚙ | ❌ | ❌ | ⚙ Support: contacts in conversations + search by phone/name |
| Create / edit contacts, tags, groups, segments | ✅ | ✅ | ✅ | ⚙ | ❌ | ❌ | ⚙ Support: edit name/tags on conversation contacts only |
| CSV import | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ | |
| Export contacts | ✅ | ✅ | ⚙ | ❌ | ❌ | ❌ | ⚙ Only if the owner enables the org setting (U-19) |
| Record consent | ✅ | ✅ | ✅ | ⚙ | ❌ | ❌ | ⚙ Support: record opt-out and customer-stated opt-in with evidence |
| Record opt-out | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | Must always be possible for customer-facing roles |
| Erase contact (data subject request) | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | Audited |
| **Templates** view | ✅ | ✅ | ✅ | 👁 | 👁 | ❌ | |
| Create / edit / submit / delete | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ | |
| **Campaigns** view & reports | ✅ | ✅ | ✅ | ❌ | ❌ | 👁 | BIL: cost view only |
| Create / edit draft, estimate, test send | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ | |
| Approve (when approval enabled) | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | Approver ≠ creator not enforced for owner (configurable) |
| Launch / schedule / pause / resume / cancel | ✅ | ✅ | ⚙ | ❌ | ❌ | ❌ | ⚙ Marketer: launch only if approved or approval disabled |
| **Inbox** view conversations | ✅ | ✅ | ❌ | ⚙ | ❌ | ❌ | ⚙ Support: all org conversations (assignment-only visibility is an R2 option) |
| Reply / send media / template in inbox | ✅ | ✅ | ❌ | ✅ | ❌ | ❌ | Billable messages show cost |
| Send a template to one contact from the contact profile (MSG-009) | ✅ | ✅ | ✅ | ⚙ | ❌ | ❌ | ⚙ Support: only contacts they can view (in conversations). Templates filtered per SRS §4.1. Added in CR-005 |
| Assign to others | ✅ | ✅ | ❌ | ⚙ | ❌ | ❌ | ⚙ Support: self-assign and unassign only |
| Notes, resolve / reopen | ✅ | ✅ | ❌ | ✅ | ❌ | ❌ | |
| Quick replies manage | ✅ | ✅ | ❌ | 👁 | ❌ | ❌ | |
| **Media** view library | ✅ | ✅ | ✅ | ⚙ | ❌ | ❌ | ⚙ Support: attachments of accessible conversations |
| Upload | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | Quota enforced |
| Delete | ✅ | ✅ | ⚙ | ❌ | ❌ | ❌ | ⚙ Marketer: assets they uploaded |
| **Wallet** view balance | ✅ | 👁 | 👁 | ❌ | 👁 | ✅ | MKT needs balance for estimates |
| View ledger / payment history / export | ✅ | 👁 | ❌ | ❌ | ❌ | ✅ | |
| Recharge | ✅ | ❌ | ❌ | ❌ | ❌ | ✅ | |
| Request refund | ✅ | ❌ | ❌ | ❌ | ❌ | ✅ | Processed by super admin |
| Low-balance threshold | ✅ | ❌ | ❌ | ❌ | ❌ | ✅ | |
| **Subscription** view | ✅ | 👁 | ❌ | ❌ | ❌ | ✅ | |
| Pay / manage / cancel | ✅ | ❌ | ❌ | ❌ | ❌ | ⚙ | ⚙ BIL: pay; only owner cancels |
| Invoices (R2) | ✅ | ❌ | ❌ | ❌ | ❌ | ✅ | |
| **Reports** dashboard & usage | ✅ | ✅ | ✅ | ⚙ | ❌ | ✅ | ⚙ Support: inbox metrics only |
| Export reports | ✅ | ✅ | ✅ | ❌ | ❌ | ⚙ | ⚙ BIL: spend reports |
| **Audit log** view (org) | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | |
| **Automations (R2)** view / run logs | ✅ | ✅ | ✅ | 👁 | 👁 | ❌ | |
| Create / edit / publish | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ | HTTP nodes: OWN/ADM/DEV only (R2 decision) |
| **API keys (R2)** create / rotate / revoke | ✅ | ✅ | ❌ | ❌ | ✅ | ❌ | Re-auth |
| **Outbound webhooks (R2)** manage | ✅ | ✅ | ❌ | ❌ | ✅ | ❌ | |
| API docs view | ✅ | ✅ | ✅ | ❌ | ✅ | ❌ | |

## Platform permissions (`platform_super_admin` only)

| Action | Allowed | Controls |
|---|---|---|
| View tenant list / details / usage / health | ✅ | MFA session |
| Suspend / reactivate tenant | ✅ | Reason required, audited |
| Manage plans, feature flags, branding | ✅ | Audited |
| Create / verify / activate pricing versions | ✅ | Re-auth for activation; official source required (BILL-025) |
| Wallet adjustments | ✅ | Reason + ticket + re-auth; dual approval above threshold (U-06); compensating entries only |
| Process refunds | ✅ | Policy (U-04); re-auth; audited |
| Reconciliation cases | ✅ | Audited notes |
| View tenant message content / contacts | ⚙ | Break-glass only: reason, audit, owner notification (U-18) |
| Reset a tenant owner's MFA | ⚙ | Identity-verification procedure, re-auth, reason, 24 h delay, notification (AUTH-012) |
| Create other super admins | ❌ (in app) | Operator command only (AUTH-013) |
| Impersonate tenant user | ❌ | Never (ADMIN-009) |
| Edit or delete ledger / audit entries | ❌ | Never (BR-002, AUDIT-003) |

## API key scopes (R2, proposed)
`messages:send`, `messages:read`, `templates:read`, `contacts:write`, `contacts:read`, `campaigns:write`, `campaigns:read`, `otp:send`, `otp:verify`, `wallet:read`, `webhooks:manage`.

| Scope group | OWN | ADM | DEV |
|---|---|---|---|
| messages:send, messages:read, templates:read, otp:*, wallet:read, webhooks:manage, contacts:read | ✅ | ✅ | ✅ |
| contacts:write, campaigns:write, campaigns:read | ✅ | ✅ | ❌ |

**API capability is deliberately separate from UI capability.** A key's scopes are capped by its creator's role in the table above, not by the UI matrix: for example a developer cannot view contacts or send from the inbox UI, but may create a key with `contacts:read` and `messages:send` for a system integration. This is intended, owner-controlled (only owners grant the developer role), audited and re-auth protected. Keys are org-owned and act only within their organization. Their sends pass all guards (API-009). If the creator is removed or demoted, the keys are flagged; they must be re-owned or revoked within 24 h, otherwise they are suspended automatically (API-002).

## Testing requirement
SEC-010: every ✅ / ⚙ / ❌ cell above becomes at least one automated permission test (tenant × role × resource × action), including a cross-tenant variant per resource.

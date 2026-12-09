import { Schema, type Connection, type Model, type Types } from 'mongoose';

/**
 * Platform-scope collections (DATA_MODEL "G"): owned by the platform, not by a tenant, so they
 * carry no tenant guard. Only admin services (which require an MFA-verified platform admin) and
 * the grant script read or write them. Money still moves only through the wallet ledger.
 */

export interface PlatformAdminDoc {
  _id: Types.ObjectId;
  userId: string;
  email: string;
  status: 'active' | 'revoked';
  grantedBy: string;
  grantedAt: Date;
  revokedAt?: Date;
  /** R52: receives billing escalations (when nobody is marked, every active admin does). */
  billingContact?: boolean;
}

/**
 * Two-person money decisions (R51, 6c-S09): one administrator requests with a ticket, a reason and
 * evidence; a different administrator approves. Amounts are never typed in: they come from the
 * records and the provider.
 */
export const MONEY_DECISION_KINDS = [
  'refund_mismatch',
  'refund_release_unsent',
  'uncertain_send_charge',
] as const;
export type MoneyDecisionKind = (typeof MONEY_DECISION_KINDS)[number];

export const MONEY_DECISION_STATUSES = [
  'pending_approval',
  'applied',
  'rejected',
  'cancelled',
  'expired',
  'superseded',
] as const;
export type MoneyDecisionStatus = (typeof MONEY_DECISION_STATUSES)[number];

export interface MoneyDecisionDoc {
  _id: Types.ObjectId;
  kind: MoneyDecisionKind;
  caseId: Types.ObjectId;
  organizationId: Types.ObjectId;
  ticketRef: string;
  reason: string;
  /** Provider evidence the decision rests on (IDs, statuses, paise as strings). */
  evidence: Record<string, string>;
  /** What approving will do, in words and paise, as shown to both administrators. */
  effect: Record<string, string>;
  status: MoneyDecisionStatus;
  /** Equals the case ID while pending: one open request per case (unique). */
  activeKey?: string;
  requestedBy: string;
  requestedAt: Date;
  expiresAt: Date;
  decidedBy?: string;
  decidedAt?: Date;
  decisionReason?: string;
}

/** Known flags (PLAT-002). Defaults are on; flags can switch features off or back on, never grant permissions. */
export const FEATURE_FLAGS = {
  campaigns: 'Campaign launches',
  media_uploads: 'Media uploads',
  inbox_replies: 'Inbox replies and single sends',
} as const;
export type FeatureFlagKey = keyof typeof FEATURE_FLAGS;

export interface FeatureFlagDoc {
  _id: Types.ObjectId;
  key: FeatureFlagKey;
  scope: 'global' | 'plan' | 'org';
  /** Plan code or organization ID; empty for global. */
  refId: string;
  enabled: boolean;
  updatedBy: string;
  updatedAt: Date;
}

/** Media is not offered until it has a reader (5i-S09). */
export const BREAK_GLASS_SCOPES = ['contacts', 'messages'] as const;
export type BreakGlassScope = (typeof BREAK_GLASS_SCOPES)[number];

export interface BreakGlassGrantDoc {
  _id: Types.ObjectId;
  adminUserId: string;
  organizationId: Types.ObjectId;
  scope: BreakGlassScope;
  reason: string;
  ticketRef: string;
  createdAt: Date;
  expiresAt: Date;
  revokedAt?: Date;
}

export interface AdjustmentDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  direction: 'credit' | 'debit';
  amountPaise: bigint;
  reason: string;
  ticketRef: string;
  status: 'pending_approval' | 'applied' | 'rejected' | 'cancelled' | 'expired';
  requestedBy: string;
  /** Pending requests expire undecided at this time (P6-6, UTC; default 7 days). */
  expiresAt?: Date;
  /** 5i-B03: one adjustment per submitted form (retries and second tabs post once). */
  clientRequestKey?: string;
  decidedBy?: string;
  /** The approver's or rejecter's reason (5i-B08). */
  decisionReason?: string;
  /** Applied above the dual-approval threshold while only one admin existed (U-06), flagged. */
  singleApprover?: boolean;
  createdAt: Date;
  decidedAt?: Date;
}

/**
 * Identity checks for owner two-factor recovery (AUTH-012, P6-7). At least two different checks
 * are required, one of them strong; email or a phone call alone never proves identity. The
 * procedure is in `docs/runbooks/MFA_RECOVERY.md`. Evidence stays in the support ticket.
 */
export const IDENTITY_CHECKS = {
  video_id_match:
    'Live video call: government photo ID matched to the account holder and the organization records',
  business_document:
    'Business registration or GST document matches the organization legal details on file',
  payment_record:
    'Account holder stated details of a recent payment (date, amount, reference) matching our records',
  registered_phone_callback:
    'Call-back to the phone number already on file (never a number given by the caller)',
  registered_email: 'Confirmation from the registered email address',
} as const;
export type IdentityCheck = keyof typeof IDENTITY_CHECKS;
export const STRONG_IDENTITY_CHECKS: ReadonlySet<IdentityCheck> = new Set([
  'video_id_match',
  'business_document',
]);

export const MFA_RECOVERY_STATUSES = [
  'pending_approval',
  'scheduled',
  'applying',
  'completed',
  'rejected',
  'cancelled',
  'expired',
] as const;
export type MfaRecoveryStatus = (typeof MFA_RECOVERY_STATUSES)[number];

export interface MfaRecoveryDoc {
  _id: Types.ObjectId;
  targetUserId: string;
  /** Organizations the target owned when the request was made (their audit logs get entries). */
  organizationIds: Types.ObjectId[];
  reason: string;
  ticketRef: string;
  identityChecks: IdentityCheck[];
  /** Where the evidence is kept (ticket attachment reference); never the evidence itself. */
  evidenceRef: string;
  status: MfaRecoveryStatus;
  /** Equals targetUserId while pending or scheduled: one open recovery per user (unique). */
  activeKey?: string;
  requestedBy: string;
  requestedAt: Date;
  /** A pending request expires without a second approval by then. */
  approvalDeadline: Date;
  approvedBy?: string;
  approvedAt?: Date;
  approvalReason?: string;
  /** The reset happens no earlier than this (AUTH-012: 24 h after approval). */
  effectiveAt?: Date;
  completedAt?: Date;
  closedBy?: string;
  closedAt?: Date;
  closeReason?: string;
  /** D-065: the approved escalation that allowed this request past a limit. */
  escalationId?: Types.ObjectId;
  /** D-064: when staff confirmed the ticket evidence was deleted (due 30 days after closure). */
  evidenceDeletedAt?: Date;
  evidenceDeletedBy?: string;
}

/** D-065: abuse limits, configurable (env), with these secure defaults. */
export interface MfaRecoveryLimits {
  requestsPerAdminPerDay: number;
  failedLookupsPerAdminPerDay: number;
  requestsPerPersonPer30Days: number;
  /** D-064: ticket evidence must be deleted this long after the case closes (at most 30 days). */
  evidenceRetentionDays: number;
}
export const MFA_ESCALATION_STATUSES = [
  'pending_approval',
  'approved',
  'used',
  'rejected',
  'expired',
] as const;

/** D-065: a one-time, second-admin-approved exception to the recovery limits for one email. */
export interface MfaRecoveryEscalationDoc {
  _id: Types.ObjectId;
  /** SHA-256 of the normalised email: matched without storing the address. */
  emailHash: string;
  emailMasked: string;
  ticketRef: string;
  reason: string;
  status: (typeof MFA_ESCALATION_STATUSES)[number];
  requestedBy: string;
  requestedAt: Date;
  decidedBy?: string;
  decidedAt?: Date;
  decisionReason?: string;
  /** Pending: decide by then. Approved: use by then. */
  expiresAt: Date;
  usedAt?: Date;
  usedByRecoveryId?: Types.ObjectId;
}

export interface AdminModels {
  PlatformAdmin: Model<PlatformAdminDoc>;
  FeatureFlag: Model<FeatureFlagDoc>;
  BreakGlassGrant: Model<BreakGlassGrantDoc>;
  Adjustment: Model<AdjustmentDoc>;
  MfaRecovery: Model<MfaRecoveryDoc>;
  MfaRecoveryEscalation: Model<MfaRecoveryEscalationDoc>;
  MoneyDecision: Model<MoneyDecisionDoc>;
}

const base = { versionKey: false as const, strict: 'throw' as const };

export function registerAdminModels(conn: Connection): AdminModels {
  const get = <T>(name: string, make: () => Schema<T>): Model<T> =>
    (conn.models[name] as Model<T> | undefined) ?? conn.model<T>(name, make());
  return {
    PlatformAdmin: get('PlatformAdmin', () => {
      const s = new Schema<PlatformAdminDoc>(
        {
          userId: { type: String, required: true },
          email: { type: String, required: true, maxlength: 254 },
          status: { type: String, enum: ['active', 'revoked'], required: true },
          grantedBy: { type: String, required: true },
          grantedAt: { type: Date, required: true },
          revokedAt: { type: Date },
          billingContact: { type: Boolean },
        },
        { ...base, collection: 'platform_admins' },
      );
      s.index({ userId: 1 }, { unique: true });
      return s;
    }),
    FeatureFlag: get('FeatureFlag', () => {
      const s = new Schema<FeatureFlagDoc>(
        {
          key: { type: String, enum: Object.keys(FEATURE_FLAGS), required: true },
          scope: { type: String, enum: ['global', 'plan', 'org'], required: true },
          refId: { type: String, default: '', maxlength: 64 },
          enabled: { type: Boolean, required: true },
          updatedBy: { type: String, required: true },
          updatedAt: { type: Date, required: true },
        },
        { ...base, collection: 'feature_flags' },
      );
      s.index({ key: 1, scope: 1, refId: 1 }, { unique: true });
      return s;
    }),
    MoneyDecision: get('MoneyDecision', () => {
      const s = new Schema<MoneyDecisionDoc>(
        {
          kind: { type: String, enum: MONEY_DECISION_KINDS, required: true },
          caseId: { type: Schema.Types.ObjectId, required: true },
          organizationId: { type: Schema.Types.ObjectId, required: true },
          ticketRef: { type: String, required: true, maxlength: 80 },
          reason: { type: String, required: true, maxlength: 1000 },
          evidence: { type: Schema.Types.Mixed, required: true },
          effect: { type: Schema.Types.Mixed, required: true },
          status: { type: String, enum: MONEY_DECISION_STATUSES, required: true },
          activeKey: { type: String, maxlength: 64 },
          requestedBy: { type: String, required: true },
          requestedAt: { type: Date, required: true },
          expiresAt: { type: Date, required: true },
          decidedBy: { type: String },
          decidedAt: { type: Date },
          decisionReason: { type: String, maxlength: 500 },
        },
        { ...base, collection: 'money_decisions' },
      );
      s.index(
        { activeKey: 1 },
        { unique: true, partialFilterExpression: { activeKey: { $type: 'string' } } },
      );
      s.index({ status: 1, expiresAt: 1 });
      s.index({ caseId: 1, requestedAt: -1 });
      // The record is the trail of who asked and who approved: it is never deleted.
      for (const op of ['deleteOne', 'deleteMany', 'findOneAndDelete'] as const) {
        s.pre(op, function () {
          throw new Error('money_decisions cannot be deleted');
        });
      }
      return s;
    }),
    BreakGlassGrant: get('BreakGlassGrant', () => {
      const s = new Schema<BreakGlassGrantDoc>(
        {
          adminUserId: { type: String, required: true },
          organizationId: { type: Schema.Types.ObjectId, required: true },
          scope: { type: String, enum: BREAK_GLASS_SCOPES, required: true },
          reason: { type: String, required: true, maxlength: 500 },
          ticketRef: { type: String, required: true, maxlength: 80 },
          createdAt: { type: Date, required: true },
          expiresAt: { type: Date, required: true },
          revokedAt: { type: Date },
        },
        { ...base, collection: 'break_glass_grants' },
      );
      s.index({ adminUserId: 1, organizationId: 1, expiresAt: 1 });
      return s;
    }),
    Adjustment: get('Adjustment', () => {
      const s = new Schema<AdjustmentDoc>(
        {
          organizationId: { type: Schema.Types.ObjectId, required: true },
          direction: { type: String, enum: ['credit', 'debit'], required: true },
          amountPaise: { type: Schema.Types.BigInt, required: true },
          reason: { type: String, required: true, maxlength: 500 },
          ticketRef: { type: String, required: true, maxlength: 80 },
          status: {
            type: String,
            enum: ['pending_approval', 'applied', 'rejected', 'cancelled', 'expired'],
            required: true,
          },
          requestedBy: { type: String, required: true },
          clientRequestKey: { type: String, maxlength: 64 },
          decidedBy: { type: String },
          decisionReason: { type: String, maxlength: 500 },
          singleApprover: { type: Boolean },
          createdAt: { type: Date, required: true },
          expiresAt: { type: Date },
          decidedAt: { type: Date },
        },
        { ...base, collection: 'adjustments' },
      );
      s.index({ status: 1, createdAt: -1 });
      s.index({ status: 1, expiresAt: 1 });
      s.index({ organizationId: 1, createdAt: -1 });
      s.index(
        { requestedBy: 1, clientRequestKey: 1 },
        { unique: true, partialFilterExpression: { clientRequestKey: { $type: 'string' } } },
      );
      return s;
    }),
    MfaRecovery: get('MfaRecovery', () => {
      const s = new Schema<MfaRecoveryDoc>(
        {
          targetUserId: { type: String, required: true, maxlength: 64 },
          organizationIds: { type: [Schema.Types.ObjectId], default: [] },
          reason: { type: String, required: true, maxlength: 500 },
          ticketRef: { type: String, required: true, maxlength: 80 },
          identityChecks: {
            type: [{ type: String, enum: Object.keys(IDENTITY_CHECKS) }],
            required: true,
          },
          evidenceRef: { type: String, required: true, maxlength: 120 },
          status: { type: String, enum: MFA_RECOVERY_STATUSES, required: true },
          activeKey: { type: String, maxlength: 64 },
          requestedBy: { type: String, required: true },
          requestedAt: { type: Date, required: true },
          approvalDeadline: { type: Date, required: true },
          approvedBy: { type: String },
          approvedAt: { type: Date },
          approvalReason: { type: String, maxlength: 500 },
          effectiveAt: { type: Date },
          completedAt: { type: Date },
          closedBy: { type: String },
          closedAt: { type: Date },
          closeReason: { type: String, maxlength: 500 },
          escalationId: { type: Schema.Types.ObjectId },
          evidenceDeletedAt: { type: Date },
          evidenceDeletedBy: { type: String },
        },
        { ...base, collection: 'mfa_recoveries' },
      );
      s.index(
        { activeKey: 1 },
        { unique: true, partialFilterExpression: { activeKey: { $type: 'string' } } },
      );
      s.index({ targetUserId: 1, requestedAt: -1 });
      s.index({ requestedBy: 1, requestedAt: -1 });
      s.index({ status: 1, approvalDeadline: 1 });
      return s;
    }),
    MfaRecoveryEscalation: get('MfaRecoveryEscalation', () => {
      const s = new Schema<MfaRecoveryEscalationDoc>(
        {
          emailHash: { type: String, required: true, maxlength: 64 },
          emailMasked: { type: String, required: true, maxlength: 260 },
          ticketRef: { type: String, required: true, maxlength: 80 },
          reason: { type: String, required: true, maxlength: 500 },
          status: { type: String, enum: MFA_ESCALATION_STATUSES, required: true },
          requestedBy: { type: String, required: true },
          requestedAt: { type: Date, required: true },
          decidedBy: { type: String },
          decidedAt: { type: Date },
          decisionReason: { type: String, maxlength: 500 },
          expiresAt: { type: Date, required: true },
          usedAt: { type: Date },
          usedByRecoveryId: { type: Schema.Types.ObjectId },
        },
        { ...base, collection: 'mfa_recovery_escalations' },
      );
      s.index({ emailHash: 1, status: 1, expiresAt: 1 });
      s.index({ requestedBy: 1, requestedAt: -1 });
      return s;
    }),
  };
}

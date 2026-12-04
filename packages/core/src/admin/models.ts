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
  status: 'pending_approval' | 'applied' | 'rejected' | 'cancelled';
  requestedBy: string;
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

export interface AdminModels {
  PlatformAdmin: Model<PlatformAdminDoc>;
  FeatureFlag: Model<FeatureFlagDoc>;
  BreakGlassGrant: Model<BreakGlassGrantDoc>;
  Adjustment: Model<AdjustmentDoc>;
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
            enum: ['pending_approval', 'applied', 'rejected', 'cancelled'],
            required: true,
          },
          requestedBy: { type: String, required: true },
          clientRequestKey: { type: String, maxlength: 64 },
          decidedBy: { type: String },
          decisionReason: { type: String, maxlength: 500 },
          singleApprover: { type: Boolean },
          createdAt: { type: Date, required: true },
          decidedAt: { type: Date },
        },
        { ...base, collection: 'adjustments' },
      );
      s.index({ status: 1, createdAt: -1 });
      s.index({ organizationId: 1, createdAt: -1 });
      s.index(
        { requestedBy: 1, clientRequestKey: 1 },
        { unique: true, partialFilterExpression: { clientRequestKey: { $type: 'string' } } },
      );
      return s;
    }),
  };
}

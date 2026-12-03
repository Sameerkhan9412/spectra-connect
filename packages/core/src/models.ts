import { Schema, type Connection, type Model, type Types } from 'mongoose';
import { ROLES, type Role } from './authz/roles';
import { tenantGuardPlugin } from './tenant-guard';

/** Persistence models for the 5a security core (DATA_MODEL §3.1, §3.8). */

export const ORG_STATUSES = ['active', 'suspended', 'pending_deletion', 'deleted'] as const;
export type OrgStatus = (typeof ORG_STATUSES)[number];

export const MEMBERSHIP_STATUSES = ['invited', 'active', 'suspended', 'removed'] as const;
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];

export const INVITATION_STATUSES = ['pending', 'accepted', 'expired', 'revoked'] as const;
export type InvitationStatus = (typeof INVITATION_STATUSES)[number];

export interface OrganizationDoc {
  _id: Types.ObjectId;
  name: string;
  slug: string;
  country: string;
  timezone: string;
  defaultCountryCode: string;
  contactEmail: string;
  status: OrgStatus;
  settings: {
    lowBalanceThresholdPaise: number;
    campaignApprovalRequired: boolean;
    marketerExportEnabled: boolean;
    requireMfaForAll: boolean;
    optOutKeywords: string[];
    optInKeywords: string[];
  };
  createdBy: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface MembershipDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  userId: string;
  role: Role;
  status: MembershipStatus;
  grantedBy: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface InvitationDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  email: string;
  role: Role;
  tokenHash: string;
  expiresAt: Date;
  status: InvitationStatus;
  invitedBy: string;
  acceptedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuditLogDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  actor: { type: string; id: string };
  action: string;
  target: { kind: string; id: string };
  diff?: Record<string, unknown>;
  reason?: string;
  correlationId: string;
  ip?: string;
  userAgent?: string;
  at: Date;
}

export interface PlatformAuditLogDoc extends Omit<AuditLogDoc, 'organizationId'> {
  organizationId?: Types.ObjectId;
}

export interface CoreModels {
  Organization: Model<OrganizationDoc>;
  Membership: Model<MembershipDoc>;
  Invitation: Model<InvitationDoc>;
  AuditLog: Model<AuditLogDoc>;
  PlatformAuditLog: Model<PlatformAuditLogDoc>;
}

const opts = { timestamps: true, versionKey: false as const, strict: 'throw' as const };

function organizationSchema() {
  const s = new Schema<OrganizationDoc>(
    {
      name: { type: String, required: true, trim: true, maxlength: 120 },
      slug: { type: String, required: true },
      country: { type: String, required: true, default: 'IN' },
      timezone: { type: String, required: true, default: 'Asia/Kolkata' },
      defaultCountryCode: { type: String, required: true, default: '91' },
      contactEmail: { type: String, required: true, lowercase: true, trim: true },
      status: { type: String, enum: ORG_STATUSES, required: true, default: 'active' },
      settings: {
        lowBalanceThresholdPaise: { type: Number, default: 20_000 }, // ₹200 (D-027)
        campaignApprovalRequired: { type: Boolean, default: false },
        marketerExportEnabled: { type: Boolean, default: false }, // U-19 / D-027
        requireMfaForAll: { type: Boolean, default: false },
        optOutKeywords: { type: [String], default: ['STOP', 'UNSUBSCRIBE'] }, // D-027
        optInKeywords: { type: [String], default: ['START'] },
      },
      createdBy: { type: String, required: true },
      version: { type: Number, required: true, default: 0 },
    },
    { ...opts, collection: 'organizations' },
  );
  s.index({ slug: 1 }, { unique: true });
  return s;
}

function membershipSchema() {
  const s = new Schema<MembershipDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      userId: { type: String, required: true },
      role: { type: String, enum: ROLES, required: true },
      status: { type: String, enum: MEMBERSHIP_STATUSES, required: true },
      grantedBy: { type: String, required: true },
      version: { type: Number, required: true, default: 0 },
    },
    { ...opts, collection: 'memberships' },
  );
  s.index({ organizationId: 1, userId: 1 }, { unique: true });
  s.index({ userId: 1, status: 1 });
  s.plugin(tenantGuardPlugin, { modelName: 'Membership', collectionName: 'memberships' });
  return s;
}

function invitationSchema() {
  const s = new Schema<InvitationDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      email: { type: String, required: true, lowercase: true, trim: true },
      role: { type: String, enum: ROLES, required: true },
      tokenHash: { type: String, required: true },
      expiresAt: { type: Date, required: true },
      status: { type: String, enum: INVITATION_STATUSES, required: true, default: 'pending' },
      invitedBy: { type: String, required: true },
      acceptedBy: { type: String },
    },
    { ...opts, collection: 'invitations' },
  );
  s.index({ tokenHash: 1 }, { unique: true });
  s.index({ organizationId: 1, email: 1, status: 1 });
  s.plugin(tenantGuardPlugin, { modelName: 'Invitation', collectionName: 'invitations' });
  return s;
}

function auditFields() {
  return {
    actor: { type: { type: String, required: true }, id: { type: String, required: true } },
    action: { type: String, required: true },
    target: { kind: { type: String, required: true }, id: { type: String, required: true } },
    diff: { type: Schema.Types.Mixed },
    reason: { type: String },
    correlationId: { type: String, required: true },
    ip: { type: String },
    userAgent: { type: String },
    at: { type: Date, required: true },
  };
}

function auditLogSchema() {
  const s = new Schema<AuditLogDoc>(
    { organizationId: { type: Schema.Types.ObjectId, required: true }, ...auditFields() },
    { versionKey: false, strict: 'throw', collection: 'audit_logs' },
  );
  s.index({ organizationId: 1, at: -1 });
  s.plugin(tenantGuardPlugin, { modelName: 'AuditLog', collectionName: 'audit_logs' });
  // Insert-only (AUDIT-003): block every update and delete through the model.
  const blocked = [
    'updateOne',
    'updateMany',
    'findOneAndUpdate',
    'replaceOne',
    'deleteOne',
    'deleteMany',
    'findOneAndDelete',
    'findOneAndReplace',
  ] as const;
  blockNonInserts(s, 'audit_logs', blocked);
  return s;
}

/** Insert-only enforcement at the model level (AUDIT-003); a DB-level insert-only role follows in Phase 9. */
export function blockNonInserts(s: Schema, name: string, ops: readonly string[]): void {
  for (const op of ops) {
    s.pre(op as 'updateOne', function () {
      throw new Error(`${name} is insert-only`);
    });
  }
  s.pre('bulkWrite', function (this: unknown, ...args: unknown[]) {
    const writes = (args.find((a) => Array.isArray(a)) ?? []) as Record<string, unknown>[];
    if (writes.some((w) => Object.keys(w)[0] !== 'insertOne'))
      throw new Error(`${name} is insert-only`);
  });
}

function platformAuditLogSchema() {
  const s = new Schema<PlatformAuditLogDoc>(
    { organizationId: { type: Schema.Types.ObjectId }, ...auditFields() },
    { versionKey: false, strict: 'throw', collection: 'platform_audit_logs' },
  );
  s.index({ at: -1 });
  blockNonInserts(s, 'platform_audit_logs', [
    'updateOne',
    'updateMany',
    'findOneAndUpdate',
    'replaceOne',
    'deleteOne',
    'deleteMany',
    'findOneAndDelete',
    'findOneAndReplace',
  ]);
  return s;
}

export function registerCoreModels(conn: Connection): CoreModels {
  const get = <T>(name: string, schema: () => Schema<T>): Model<T> =>
    (conn.models[name] as Model<T> | undefined) ?? conn.model<T>(name, schema());
  return {
    Organization: get('Organization', organizationSchema),
    Membership: get('Membership', membershipSchema),
    Invitation: get('Invitation', invitationSchema),
    AuditLog: get('AuditLog', auditLogSchema),
    PlatformAuditLog: get('PlatformAuditLog', platformAuditLogSchema),
  };
}

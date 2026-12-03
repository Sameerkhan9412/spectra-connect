import type { TemplateCategory, TemplateDefinition, TemplateStatus } from '@spectra/whatsapp';
import { TEMPLATE_CATEGORIES, TEMPLATE_STATUSES } from '@spectra/whatsapp';
import { Schema, type Connection, type Model, type Types } from 'mongoose';
import { tenantGuardPlugin } from '../tenant-guard';

/** WhatsApp, templates and webhook ingestion persistence (DATA_MODEL §3.2, §3.4, §3.8). */

export interface WhatsAppAccountDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  provider: 'mock' | 'meta-cloud';
  wabaId: string;
  businessId?: string;
  /** AES-256-GCM ciphertext with key ID (WA-005); never returned to clients. */
  accessTokenEnc?: string;
  status: 'active' | 'disconnected';
  connectedBy: string;
  disconnectedAt?: Date;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface WhatsAppNumberDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  accountId: Types.ObjectId;
  provider: 'mock' | 'meta-cloud';
  phoneNumberId: string;
  displayPhone: string;
  verifiedName?: string;
  qualityRating?: string;
  providerStatus?: string;
  portfolioMessagingLimit?: string;
  nameStatus?: string;
  throughputLimitMps: number;
  status: 'connected' | 'disconnected' | 'restricted';
  healthSyncedAt?: Date;
  lastProviderEvent?: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface TemplateDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  accountId: Types.ObjectId;
  name: string;
  language: string;
  category: TemplateCategory;
  providerCategory?: TemplateCategory;
  categoryChangedAt?: Date;
  definition: TemplateDefinition;
  status: TemplateStatus;
  providerTemplateId?: string;
  rejectionReason?: string;
  /** Synced from the provider and not edited here yet (TPL-006). */
  readOnly: boolean;
  createdBy: string;
  submittedAt?: Date;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface WebhookEventDoc {
  _id: Types.ObjectId;
  source: 'meta' | 'mock' | 'razorpay' | 'cloudinary';
  dedupKey: string;
  /** sha256 of the signed body (payment webhooks: the event-ID header is not signed, 5e-S03). */
  bodyHash?: string;
  /** Encrypted raw payload (contains phone numbers and message text). */
  payloadEnc: string;
  status: 'received' | 'processed' | 'quarantined' | 'failed';
  organizationIds: Types.ObjectId[];
  /** Keyed phone hashes of the people in the payload, for erasure (PRIV-006). */
  contactRefs?: string[];
  /** Set when erasure replaced the payload. */
  redactedAt?: Date;
  outcome?: Record<string, number>;
  quarantineReason?: string;
  receivedAt: Date;
  processedAt?: Date;
  attempts: number;
}

export interface WebhookDedupDoc {
  _id: Types.ObjectId;
  /** `effect:source-dedup-key`, e.g. `template:meta:tpl:123:APPROVED:…` (WA-007). */
  key: string;
  at: Date;
}

export interface WhatsAppModels {
  WhatsAppAccount: Model<WhatsAppAccountDoc>;
  WhatsAppNumber: Model<WhatsAppNumberDoc>;
  Template: Model<TemplateDoc>;
  WebhookEvent: Model<WebhookEventDoc>;
  WebhookDedup: Model<WebhookDedupDoc>;
}

const opts = { timestamps: true, versionKey: false as const, strict: 'throw' as const };
const guard = (s: Schema, modelName: string, collectionName: string) =>
  s.plugin(tenantGuardPlugin, { modelName, collectionName });

function accountSchema() {
  const s = new Schema<WhatsAppAccountDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      provider: { type: String, enum: ['mock', 'meta-cloud'], required: true },
      wabaId: { type: String, required: true },
      businessId: { type: String },
      accessTokenEnc: { type: String },
      status: { type: String, enum: ['active', 'disconnected'], required: true },
      connectedBy: { type: String, required: true },
      disconnectedAt: { type: Date },
      version: { type: Number, required: true, default: 0 },
    },
    { ...opts, collection: 'whatsapp_accounts' },
  );
  // WA-004: a WABA is actively mapped to one organization only.
  s.index(
    { provider: 1, wabaId: 1 },
    { unique: true, partialFilterExpression: { status: 'active' } },
  );
  s.index({ organizationId: 1, status: 1 });
  guard(s, 'WhatsAppAccount', 'whatsapp_accounts');
  return s;
}

function numberSchema() {
  const s = new Schema<WhatsAppNumberDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      accountId: { type: Schema.Types.ObjectId, required: true },
      provider: { type: String, enum: ['mock', 'meta-cloud'], required: true },
      phoneNumberId: { type: String, required: true },
      displayPhone: { type: String, required: true },
      verifiedName: { type: String },
      qualityRating: { type: String },
      providerStatus: { type: String },
      portfolioMessagingLimit: { type: String },
      nameStatus: { type: String },
      throughputLimitMps: { type: Number, required: true, default: 80 }, // M10 default, configurable
      status: { type: String, enum: ['connected', 'disconnected', 'restricted'], required: true },
      healthSyncedAt: { type: Date },
      lastProviderEvent: { type: String },
      version: { type: Number, required: true, default: 0 },
    },
    { ...opts, collection: 'whatsapp_numbers' },
  );
  // WA-004 / WA-008: one live mapping per provider number; the webhook tenant mapping reads this.
  s.index(
    { provider: 1, phoneNumberId: 1 },
    { unique: true, partialFilterExpression: { status: { $in: ['connected', 'restricted'] } } },
  );
  s.index({ organizationId: 1, status: 1 });
  guard(s, 'WhatsAppNumber', 'whatsapp_numbers');
  return s;
}

function templateSchema() {
  const s = new Schema<TemplateDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      accountId: { type: Schema.Types.ObjectId, required: true },
      name: { type: String, required: true },
      language: { type: String, required: true },
      category: { type: String, enum: TEMPLATE_CATEGORIES, required: true },
      providerCategory: { type: String, enum: TEMPLATE_CATEGORIES },
      categoryChangedAt: { type: Date },
      definition: { type: Schema.Types.Mixed, required: true },
      status: { type: String, enum: TEMPLATE_STATUSES, required: true },
      providerTemplateId: { type: String },
      rejectionReason: { type: String, maxlength: 500 },
      readOnly: { type: Boolean, required: true, default: false },
      createdBy: { type: String, required: true },
      submittedAt: { type: Date },
      version: { type: Number, required: true, default: 0 },
    },
    { ...opts, collection: 'templates' },
  );
  s.index({ organizationId: 1, accountId: 1, name: 1, language: 1 }, { unique: true });
  s.index({ organizationId: 1, status: 1 });
  s.index({ organizationId: 1, providerTemplateId: 1 });
  guard(s, 'Template', 'templates');
  return s;
}

// Platform-scoped (G): the tenant is unknown until processing resolves it from stored mappings.
function webhookEventSchema() {
  const s = new Schema<WebhookEventDoc>(
    {
      source: { type: String, enum: ['meta', 'mock', 'razorpay', 'cloudinary'], required: true },
      dedupKey: { type: String, required: true },
      bodyHash: { type: String },
      payloadEnc: { type: String, required: true },
      status: {
        type: String,
        enum: ['received', 'processed', 'quarantined', 'failed'],
        required: true,
      },
      organizationIds: { type: [Schema.Types.ObjectId], default: [] },
      contactRefs: { type: [String], default: undefined },
      redactedAt: { type: Date },
      outcome: { type: Schema.Types.Mixed },
      quarantineReason: { type: String },
      receivedAt: { type: Date, required: true },
      processedAt: { type: Date },
      attempts: { type: Number, required: true, default: 0 },
    },
    { versionKey: false, strict: 'throw', collection: 'webhook_events' },
  );
  s.index({ source: 1, dedupKey: 1 }, { unique: true }); // WA-007
  s.index(
    { source: 1, bodyHash: 1 },
    { unique: true, partialFilterExpression: { bodyHash: { $type: 'string' } } },
  );
  s.index({ status: 1, receivedAt: 1 });
  s.index({ contactRefs: 1 }, { partialFilterExpression: { contactRefs: { $exists: true } } });
  s.index({ receivedAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 }); // cleanup only (D-026)
  return s;
}

function webhookDedupSchema() {
  const s = new Schema<WebhookDedupDoc>(
    { key: { type: String, required: true }, at: { type: Date, required: true } },
    { versionKey: false, strict: 'throw', collection: 'webhook_dedup' },
  );
  s.index({ key: 1 }, { unique: true });
  s.index({ at: 1 }, { expireAfterSeconds: 30 * 24 * 3600 }); // longer than Meta's 7-day retry (M13)
  return s;
}

export function registerWhatsAppModels(conn: Connection): WhatsAppModels {
  const get = <T>(name: string, schema: () => Schema<T>): Model<T> =>
    (conn.models[name] as Model<T> | undefined) ?? conn.model<T>(name, schema());
  return {
    WhatsAppAccount: get('WhatsAppAccount', accountSchema),
    WhatsAppNumber: get('WhatsAppNumber', numberSchema),
    Template: get('Template', templateSchema),
    WebhookEvent: get('WebhookEvent', webhookEventSchema),
    WebhookDedup: get('WebhookDedup', webhookDedupSchema),
  };
}

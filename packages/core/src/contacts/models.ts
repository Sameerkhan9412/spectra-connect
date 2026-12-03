import { Schema, type Connection, type Model, type Types } from 'mongoose';
import { tenantGuardPlugin } from '../tenant-guard';

/** Contacts, consent and segmentation models (DATA_MODEL §3.3, CRM-001…016). */

export const CONSENT_SCOPES = ['marketing', 'utility', 'authentication'] as const;
export type ConsentScope = (typeof CONSENT_SCOPES)[number];
export const CONSENT_STATUSES = ['opted_in', 'opted_out', 'unknown'] as const;
export type ConsentStatus = (typeof CONSENT_STATUSES)[number];
export const CONSENT_SOURCES = ['import', 'manual', 'inbound', 'form', 'api'] as const;
export type ConsentSource = (typeof CONSENT_SOURCES)[number];

export type ConsentSummary = Record<ConsentScope, ConsentStatus>;

export interface ContactDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  phoneE164?: string;
  phoneHash?: string;
  /** Provider business-scoped user ID (CRM-016); a contact may have a phone, a BSUID or both. */
  bsuid?: string;
  name?: string;
  email?: string;
  language?: string;
  customFields: Record<string, string | number | boolean | null>;
  tags: string[];
  groupIds: Types.ObjectId[];
  consent: ConsentSummary;
  lastInboundAt?: Date;
  erasedAt?: Date;
  createdBy: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface ConsentRecordDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  contactId: Types.ObjectId;
  phoneHash?: string;
  scope: ConsentScope;
  status: ConsentStatus;
  source: ConsentSource;
  evidenceNote?: string;
  actorId: string;
  at: Date;
  recordedAt?: Date;
}

export interface SuppressionDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  phoneHash: string;
  reason: string;
  actorId: string;
  at: Date;
}

export interface ContactGroupDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  name: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface SegmentFilter {
  tags?: string[];
  groupIds?: string[];
  consent?: { scope: ConsentScope; status: ConsentStatus };
  createdAfter?: string;
}

export interface SegmentDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  name: string;
  filter: SegmentFilter;
  createdAt: Date;
  updatedAt: Date;
}

export const CUSTOM_FIELD_TYPES = ['text', 'number', 'date', 'boolean', 'select'] as const;
export type CustomFieldType = (typeof CUSTOM_FIELD_TYPES)[number];

export interface CustomFieldDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  key: string;
  label: string;
  type: CustomFieldType;
  options: string[];
  createdAt: Date;
  updatedAt: Date;
}

export interface ImportRow {
  phoneE164: string;
  name?: string;
  email?: string;
  tags?: string[];
  customFields?: Record<string, string>;
}

export interface ImportJobDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  status: 'previewed' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  fileName: string;
  duplicatePolicy?: 'skip' | 'update';
  failureReason?: string;
  consent: {
    scopes: ConsentScope[];
    source: ConsentSource;
    date?: Date;
    evidenceNote?: string;
  } | null;
  counts: {
    total: number;
    valid: number;
    invalid: number;
    duplicateInFile: number;
    existing: number;
    imported: number;
    updated: number;
    skipped: number;
  };
  errors: { row: number; reason: string }[];
  /** Normalised valid rows, kept only between preview and commit; removed afterwards (CRM-003). */
  rows?: ImportRow[];
  createdBy: string;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

/** CRM-012: asynchronous export; the file is downloadable by the requester for 15 minutes. */
export interface ExportJobDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  status: 'queued' | 'ready' | 'failed' | 'expired';
  requestedBy: string;
  rows?: number;
  /** CSV text, kept only until `expiresAt` (validity is checked in code; TTL is cleanup). */
  file?: string;
  failureReason?: string;
  readyAt?: Date;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface ErasureTombstoneDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  contactId: Types.ObjectId;
  phoneHash?: string;
  erasedAt: Date;
  erasedBy: string;
}

export interface ContactModels {
  Contact: Model<ContactDoc>;
  ConsentRecord: Model<ConsentRecordDoc>;
  Suppression: Model<SuppressionDoc>;
  ContactGroup: Model<ContactGroupDoc>;
  Segment: Model<SegmentDoc>;
  CustomField: Model<CustomFieldDoc>;
  ImportJob: Model<ImportJobDoc>;
  ExportJob: Model<ExportJobDoc>;
  ErasureTombstone: Model<ErasureTombstoneDoc>;
}

const base = { versionKey: false as const, strict: 'throw' as const };
const guard = (s: Schema, modelName: string, collectionName: string) =>
  s.plugin(tenantGuardPlugin, { modelName, collectionName });
const consentDefault = () => ({
  marketing: 'unknown',
  utility: 'unknown',
  authentication: 'unknown',
});

function contactSchema() {
  const s = new Schema<ContactDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      phoneE164: { type: String },
      phoneHash: { type: String },
      bsuid: { type: String, maxlength: 128 },
      name: { type: String, trim: true, maxlength: 200 },
      email: { type: String, trim: true, lowercase: true, maxlength: 254 },
      language: { type: String, maxlength: 10 },
      customFields: { type: Schema.Types.Mixed, default: {} },
      tags: { type: [String], default: [] },
      groupIds: { type: [Schema.Types.ObjectId], default: [] },
      consent: {
        marketing: { type: String, enum: ['opted_in', 'opted_out', 'unknown'], default: 'unknown' },
        utility: { type: String, enum: ['opted_in', 'opted_out', 'unknown'], default: 'unknown' },
        authentication: {
          type: String,
          enum: ['opted_in', 'opted_out', 'unknown'],
          default: 'unknown',
        },
      },
      lastInboundAt: { type: Date },
      erasedAt: { type: Date },
      createdBy: { type: String, required: true },
      version: { type: Number, required: true, default: 0 },
    },
    { ...base, timestamps: true, collection: 'contacts', minimize: false },
  );
  // CRM-002: one active contact per phone per organization (erasure unsets the phone).
  s.index(
    { organizationId: 1, phoneE164: 1 },
    { unique: true, partialFilterExpression: { phoneE164: { $type: 'string' } } },
  );
  // CRM-016: one contact per BSUID per organization.
  s.index(
    { organizationId: 1, bsuid: 1 },
    { unique: true, partialFilterExpression: { bsuid: { $type: 'string' } } },
  );
  s.index({ organizationId: 1, tags: 1 });
  s.index({ organizationId: 1, groupIds: 1 });
  s.index({ organizationId: 1, name: 1 }, { collation: { locale: 'en', strength: 2 } });
  s.index({ organizationId: 1, createdAt: -1 });
  guard(s, 'Contact', 'contacts');
  return s;
}

function consentSchema() {
  const s = new Schema<ConsentRecordDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      contactId: { type: Schema.Types.ObjectId, required: true },
      phoneHash: { type: String },
      scope: { type: String, enum: ['marketing', 'utility', 'authentication'], required: true },
      status: { type: String, enum: ['opted_in', 'opted_out', 'unknown'], required: true },
      source: {
        type: String,
        enum: ['import', 'manual', 'inbound', 'form', 'api'],
        required: true,
      },
      evidenceNote: { type: String, maxlength: 1000 },
      actorId: { type: String, required: true },
      /** When consent was given (as declared); `recordedAt` is when we stored it (C5c-03). */
      at: { type: Date, required: true },
      recordedAt: { type: Date },
    },
    { ...base, collection: 'consents' },
  );
  s.index({ organizationId: 1, contactId: 1, scope: 1, at: -1 });
  guard(s, 'ConsentRecord', 'consents');
  // CRM-008: append-only. The single exception is erasure removing free-text notes
  // (`{ erasure: true }` option, `$unset: { evidenceNote }` only), 5c review C5c-10.
  for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate'] as const) {
    s.pre(op as 'updateOne', function () {
      const erasure = (this.getOptions() as { erasure?: unknown }).erasure === true;
      const update = this.getUpdate() as Record<string, unknown> | null;
      const keys = Object.keys(update ?? {});
      const unset = (update?.$unset ?? {}) as Record<string, unknown>;
      const onlyNoteRemoval =
        keys.length === 1 && keys[0] === '$unset' && Object.keys(unset).join() === 'evidenceNote';
      if (!(erasure && onlyNoteRemoval)) throw new Error('consents are append-only');
    });
  }
  for (const op of [
    'replaceOne',
    'findOneAndReplace',
    'deleteOne',
    'deleteMany',
    'findOneAndDelete',
  ] as const) {
    s.pre(op as 'deleteOne', function () {
      throw new Error('consents are append-only');
    });
  }
  return s;
}

function suppressionSchema() {
  const s = new Schema<SuppressionDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      phoneHash: { type: String, required: true },
      reason: { type: String, required: true, maxlength: 200 },
      actorId: { type: String, required: true },
      at: { type: Date, required: true },
    },
    { ...base, collection: 'suppressions' },
  );
  s.index({ organizationId: 1, phoneHash: 1 }, { unique: true });
  guard(s, 'Suppression', 'suppressions');
  return s;
}

function groupSchema() {
  const s = new Schema<ContactGroupDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      name: { type: String, required: true, trim: true, maxlength: 80 },
    },
    { ...base, timestamps: true, collection: 'contact_groups' },
  );
  s.index(
    { organizationId: 1, name: 1 },
    { unique: true, collation: { locale: 'en', strength: 2 } },
  );
  guard(s, 'ContactGroup', 'contact_groups');
  return s;
}

function segmentSchema() {
  const s = new Schema<SegmentDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      name: { type: String, required: true, trim: true, maxlength: 80 },
      filter: { type: Schema.Types.Mixed, required: true },
    },
    { ...base, timestamps: true, collection: 'segments' },
  );
  s.index(
    { organizationId: 1, name: 1 },
    { unique: true, collation: { locale: 'en', strength: 2 } },
  );
  guard(s, 'Segment', 'segments');
  return s;
}

function customFieldSchema() {
  const s = new Schema<CustomFieldDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      key: { type: String, required: true, match: /^[a-z][a-z0-9_]{0,39}$/ },
      label: { type: String, required: true, trim: true, maxlength: 60 },
      type: { type: String, enum: ['text', 'number', 'date', 'boolean', 'select'], required: true },
      options: { type: [String], default: [] },
    },
    { ...base, timestamps: true, collection: 'custom_field_definitions' },
  );
  s.index({ organizationId: 1, key: 1 }, { unique: true });
  guard(s, 'CustomField', 'custom_field_definitions');
  return s;
}

function importJobSchema() {
  const s = new Schema<ImportJobDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      status: {
        type: String,
        enum: ['previewed', 'queued', 'running', 'completed', 'failed', 'cancelled'],
        required: true,
      },
      fileName: { type: String, required: true, maxlength: 200 },
      duplicatePolicy: { type: String, enum: ['skip', 'update'] },
      failureReason: { type: String, maxlength: 300 },
      consent: { type: Schema.Types.Mixed, default: null },
      counts: { type: Schema.Types.Mixed, required: true },
      errors: { type: [{ row: Number, reason: String, _id: false }], default: [] },
      rows: { type: Schema.Types.Mixed },
      createdBy: { type: String, required: true },
      expiresAt: { type: Date, required: true },
    },
    { ...base, timestamps: true, collection: 'import_jobs', suppressReservedKeysWarning: true },
  );
  s.index({ organizationId: 1, createdAt: -1 });
  // Cleanup only (PRIV-004): previews and error reports expire after 7 days.
  s.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  guard(s, 'ImportJob', 'import_jobs');
  return s;
}

function exportJobSchema() {
  const s = new Schema<ExportJobDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      status: { type: String, enum: ['queued', 'ready', 'failed', 'expired'], required: true },
      requestedBy: { type: String, required: true },
      rows: { type: Number },
      file: { type: String },
      failureReason: { type: String, maxlength: 300 },
      readyAt: { type: Date },
      expiresAt: { type: Date, required: true },
    },
    { ...base, timestamps: true, collection: 'export_jobs' },
  );
  s.index({ organizationId: 1, createdAt: -1 });
  // Cleanup only: download validity is checked in code (PRIV-004). One day after expiry.
  s.index({ expiresAt: 1 }, { expireAfterSeconds: 24 * 3600 });
  guard(s, 'ExportJob', 'export_jobs');
  return s;
}

function tombstoneSchema() {
  const s = new Schema<ErasureTombstoneDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      contactId: { type: Schema.Types.ObjectId, required: true },
      phoneHash: { type: String },
      erasedAt: { type: Date, required: true },
      erasedBy: { type: String, required: true },
    },
    { ...base, collection: 'erasure_tombstones' },
  );
  s.index({ organizationId: 1, contactId: 1 }, { unique: true });
  guard(s, 'ErasureTombstone', 'erasure_tombstones');
  return s;
}

export function registerContactModels(conn: Connection): ContactModels {
  const get = <T>(name: string, schema: () => Schema<T>): Model<T> =>
    (conn.models[name] as Model<T> | undefined) ?? conn.model<T>(name, schema());
  return {
    Contact: get('Contact', contactSchema),
    ConsentRecord: get('ConsentRecord', consentSchema),
    Suppression: get('Suppression', suppressionSchema),
    ContactGroup: get('ContactGroup', groupSchema),
    Segment: get('Segment', segmentSchema),
    CustomField: get('CustomField', customFieldSchema),
    ImportJob: get('ImportJob', importJobSchema),
    ExportJob: get('ExportJob', exportJobSchema),
    ErasureTombstone: get('ErasureTombstone', tombstoneSchema),
  };
}

export { consentDefault };

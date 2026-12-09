import { Schema, type Connection, type Model, type Types } from 'mongoose';
import { tenantGuardPlugin } from '../tenant-guard';

/**
 * Campaigns, recipients and outbound messages (DATA_MODEL §3.4, §3.5). Money on lines is Int64
 * paise (`Schema.Types.BigInt`, read with `big()`), changed only with `$set` of computed values.
 */

export const CAMPAIGN_STATUSES = [
  'draft',
  'pending_approval',
  'approved',
  'scheduled',
  'running',
  'paused',
  'completed',
  'cancelled',
  'failed',
  'failed_insufficient_funds',
  'failed_missed',
  'financially_closed',
] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const EXCLUSION_REASONS = [
  'no_consent',
  'opted_out',
  'suppressed',
  'invalid_number',
  'duplicate',
  'missing_variable',
  'erased',
  'no_price',
  'cancelled',
  'provider_rejected',
] as const;
export type ExclusionReason = (typeof EXCLUSION_REASONS)[number];

export interface AudienceSpec {
  groupIds: string[];
  tags: string[];
  segmentIds: string[];
  contactIds: string[];
}

/** CAM-015: one entry per template variable {{n}}. */
export interface VariableMapping {
  source: 'name' | 'email' | 'phone' | 'custom' | 'static';
  key?: string;
  value?: string;
  fallback?: string;
}

export interface CampaignDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  name: string;
  numberId?: Types.ObjectId;
  templateId?: Types.ObjectId;
  audience: AudienceSpec;
  variableMapping: VariableMapping[];
  /** D-066: `authorizedTotalPaise` is the estimate the user approved when scheduling. */
  schedule?: { at: Date; timezone: string; authorizedTotalPaise?: string };
  status: CampaignStatus;
  approval?: {
    state: 'pending' | 'approved' | 'rejected';
    by?: string;
    at?: Date;
    comment?: string;
  };
  launchAttemptId?: Types.ObjectId;
  launchStartedAt?: Date;
  committedAttemptId?: Types.ObjectId;
  lastLaunchError?: { code: string; message: string; shortfallPaise?: string; at: Date };
  /** Category the lines were priced for (TPL-008 re-pricing compares against it). */
  pricedCategory?: string;
  lineGeneration: number;
  repricing?: { targetGeneration: number; state: 'running' | 'blocked'; shortfallPaise?: string };
  pauseReason?: string;
  pausedAt?: Date;
  pauseNoticeSentAt?: Date;
  reservationId?: Types.ObjectId;
  counters: Record<string, number>;
  startedAt?: Date;
  completedAt?: Date;
  createdBy: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export const RECIPIENT_STATES = [
  'pending',
  'dispatching',
  'excluded',
  'submitted',
  'done',
] as const;
export type RecipientState = (typeof RECIPIENT_STATES)[number];

export interface RecipientLine {
  generation: number;
  amountPaise: bigint;
  unitPriceMicroPaise: bigint;
  pricingVersionId: Types.ObjectId;
  category: string;
  market: string;
  status: 'held' | 'pending_reconciliation' | 'settled' | 'released' | 'reversed';
  deadlineAt?: Date;
  settledPaise?: bigint;
  closedAt?: Date;
  /** CR-009 (D-070): reconciliation window ended with no status; funds stay held for an admin decision. */
  escalatedAt?: Date;
  /** D-078: when the outcome became uncertain, and when the customer was told about the hold. */
  uncertainSince?: Date;
  heldNoticeAt?: Date;
}

export interface CampaignRecipientDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  campaignId: Types.ObjectId;
  launchAttemptId: Types.ObjectId;
  contactId: Types.ObjectId;
  recipient: { phoneE164: string };
  variables: string[];
  state: RecipientState;
  exclusionReason?: ExclusionReason;
  dispatchLeaseId?: string;
  dispatchLeaseUntil?: Date;
  retryAt?: Date;
  messageId?: Types.ObjectId;
  line: RecipientLine;
  version: number;
  createdAt: Date;
}

export const MESSAGE_STATUSES = [
  'queued',
  'submitted',
  'sent',
  'delivered',
  'read',
  'failed',
  'unknown',
  'failed_unreconciled',
] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

export const MESSAGE_TYPES = [
  'template',
  'text',
  'image',
  'video',
  'document',
  'audio',
  'sticker',
  'interactive',
  'button',
  'reaction',
  'location',
  'unsupported',
] as const;

export interface MessageBilling {
  pricingVersionId: Types.ObjectId;
  category: string;
  market: string;
  pricePaise: bigint;
  billable?: boolean;
  providerCategory?: string;
  settlementState: 'none' | 'pending' | 'settled' | 'released';
  /** 5i-B04: the amount actually charged (BR-025 may differ from the reserved price). */
  chargedPaise?: bigint;
  /** Single sends (inbox, MSG-009): their own reservation (BILL-029). */
  reservationId?: Types.ObjectId;
}

/**
 * One message, inbound or outbound (DATA_MODEL §3.4). Campaign messages carry their recipient in
 * `origin`; inbox and single sends carry a reservation in `billing`; inbound messages have no
 * billing. Threads are read by contact and number.
 */
export interface MessageDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  contactId: Types.ObjectId;
  numberId: Types.ObjectId;
  conversationId?: Types.ObjectId;
  provider: string;
  recipient: { phoneE164?: string; bsuid?: string };
  direction: 'in' | 'out';
  type: (typeof MESSAGE_TYPES)[number];
  /** Text, caption or summary; redactable (D-026). */
  body?: string;
  mediaId?: string;
  /**
   * Stored media (5h): the asset sent, or the asset an inbound file was stored as. `error`
   * records inbound media that could not be stored (MEDIA-008).
   */
  media?: {
    assetId?: Types.ObjectId;
    kind?: string;
    filename?: string;
    error?: 'unsupported' | 'unavailable' | 'too_large';
  };
  templateRef?: { id: Types.ObjectId; name: string; language: string; category: string };
  params: string[];
  origin: {
    kind: 'campaign' | 'inbox' | 'single' | 'inbound';
    refId?: Types.ObjectId;
    recipientId?: Types.ObjectId;
    userId?: string;
  };
  idempotencyKey: string;
  status: MessageStatus | 'received';
  statusHistory: { status: string; at: Date; providerAt?: Date }[];
  providerMessageId?: string;
  providerAt?: Date;
  error?: { class: string; code: string };
  billing?: MessageBilling;
  dispatch: { attemptAt?: Date; leaseId?: string; callbackData?: string };
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/** MSG-003: status events that arrived before we knew the message (re-correlated later). */
export interface ParkedStatusDoc {
  _id: Types.ObjectId;
  provider: string;
  providerMessageId: string;
  callbackData?: string;
  organizationId: Types.ObjectId;
  numberId: Types.ObjectId;
  event: Record<string, unknown>;
  firstSeenAt: Date;
  attempts: number;
  flaggedAt?: Date;
}

export interface CampaignModels {
  Campaign: Model<CampaignDoc>;
  CampaignRecipient: Model<CampaignRecipientDoc>;
  Message: Model<MessageDoc>;
  ParkedStatus: Model<ParkedStatusDoc>;
}

const opts = { timestamps: true, versionKey: false as const, strict: 'throw' as const };

function campaignSchema() {
  const s = new Schema<CampaignDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      name: { type: String, required: true, trim: true, maxlength: 120 },
      numberId: { type: Schema.Types.ObjectId },
      templateId: { type: Schema.Types.ObjectId },
      audience: {
        groupIds: { type: [String], default: [] },
        tags: { type: [String], default: [] },
        segmentIds: { type: [String], default: [] },
        contactIds: { type: [String], default: [] },
      },
      variableMapping: {
        type: [
          new Schema<VariableMapping>(
            {
              source: {
                type: String,
                enum: ['name', 'email', 'phone', 'custom', 'static'],
                required: true,
              },
              key: { type: String, maxlength: 40 },
              value: { type: String, maxlength: 200 },
              fallback: { type: String, maxlength: 200 },
            },
            { _id: false, strict: 'throw' },
          ),
        ],
        default: [],
      },
      schedule: {
        at: { type: Date },
        timezone: { type: String },
        authorizedTotalPaise: { type: String, maxlength: 20 },
      },
      status: { type: String, enum: CAMPAIGN_STATUSES, required: true },
      approval: {
        state: { type: String, enum: ['pending', 'approved', 'rejected'] },
        by: { type: String },
        at: { type: Date },
        comment: { type: String, maxlength: 500 },
      },
      launchAttemptId: { type: Schema.Types.ObjectId },
      launchStartedAt: { type: Date },
      committedAttemptId: { type: Schema.Types.ObjectId },
      lastLaunchError: {
        code: { type: String },
        message: { type: String, maxlength: 300 },
        shortfallPaise: { type: String },
        at: { type: Date },
      },
      pricedCategory: { type: String },
      lineGeneration: { type: Number, required: true, default: 0 },
      repricing: {
        targetGeneration: { type: Number },
        state: { type: String, enum: ['running', 'blocked'] },
        shortfallPaise: { type: String },
      },
      pauseReason: { type: String, maxlength: 120 },
      pausedAt: { type: Date },
      pauseNoticeSentAt: { type: Date },
      reservationId: { type: Schema.Types.ObjectId },
      counters: { type: Schema.Types.Mixed, default: {} },
      startedAt: { type: Date },
      completedAt: { type: Date },
      createdBy: { type: String, required: true },
      version: { type: Number, required: true, default: 0 },
    },
    { ...opts, collection: 'campaigns', minimize: false },
  );
  s.index({ organizationId: 1, status: 1, updatedAt: -1 });
  s.index({ status: 1, 'schedule.at': 1 }); // scheduler (platform scan of due campaigns)
  s.index({ organizationId: 1, templateId: 1, status: 1 });
  s.plugin(tenantGuardPlugin, { modelName: 'Campaign', collectionName: 'campaigns' });
  return s;
}

function recipientSchema() {
  const s = new Schema<CampaignRecipientDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      campaignId: { type: Schema.Types.ObjectId, required: true },
      launchAttemptId: { type: Schema.Types.ObjectId, required: true },
      contactId: { type: Schema.Types.ObjectId, required: true },
      recipient: { phoneE164: { type: String, required: true } },
      variables: { type: [String], default: [] },
      state: { type: String, enum: RECIPIENT_STATES, required: true },
      exclusionReason: { type: String, enum: EXCLUSION_REASONS },
      dispatchLeaseId: { type: String },
      dispatchLeaseUntil: { type: Date },
      retryAt: { type: Date },
      messageId: { type: Schema.Types.ObjectId },
      line: {
        generation: { type: Number, required: true, default: 0 },
        amountPaise: { type: Schema.Types.BigInt, required: true },
        unitPriceMicroPaise: { type: Schema.Types.BigInt, required: true },
        pricingVersionId: { type: Schema.Types.ObjectId, required: true },
        category: { type: String, required: true },
        market: { type: String, required: true },
        status: {
          type: String,
          enum: ['held', 'pending_reconciliation', 'settled', 'released', 'reversed'],
          required: true,
        },
        deadlineAt: { type: Date },
        settledPaise: { type: Schema.Types.BigInt },
        closedAt: { type: Date },
        escalatedAt: { type: Date },
        uncertainSince: { type: Date },
        heldNoticeAt: { type: Date },
      },
      version: { type: Number, required: true, default: 0 },
    },
    {
      timestamps: { createdAt: true, updatedAt: false },
      versionKey: false,
      strict: 'throw',
      collection: 'campaign_recipients',
    },
  );
  s.index({ campaignId: 1, launchAttemptId: 1, contactId: 1 }, { unique: true }); // CAM-012
  s.index({ organizationId: 1, campaignId: 1, launchAttemptId: 1, state: 1, _id: 1 }); // runner
  s.index({ campaignId: 1, 'line.status': 1 });
  s.index(
    { 'line.deadlineAt': 1 },
    { partialFilterExpression: { 'line.status': { $in: ['held', 'pending_reconciliation'] } } },
  );
  s.plugin(tenantGuardPlugin, {
    modelName: 'CampaignRecipient',
    collectionName: 'campaign_recipients',
  });
  return s;
}

function messageSchema() {
  const s = new Schema<MessageDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      contactId: { type: Schema.Types.ObjectId, required: true },
      numberId: { type: Schema.Types.ObjectId, required: true },
      conversationId: { type: Schema.Types.ObjectId },
      provider: { type: String, required: true },
      recipient: { phoneE164: { type: String }, bsuid: { type: String } },
      direction: { type: String, enum: ['in', 'out'], required: true },
      type: { type: String, enum: MESSAGE_TYPES, required: true },
      body: { type: String, maxlength: 4096 },
      mediaId: { type: String, maxlength: 128 },
      media: {
        type: new Schema(
          {
            assetId: { type: Schema.Types.ObjectId },
            kind: { type: String, enum: ['image', 'video', 'audio', 'document'] },
            filename: { type: String, maxlength: 200 },
            error: { type: String, enum: ['unsupported', 'unavailable', 'too_large'] },
          },
          { _id: false },
        ),
      },
      templateRef: {
        type: new Schema(
          {
            id: { type: Schema.Types.ObjectId, required: true },
            name: { type: String, required: true },
            language: { type: String, required: true },
            category: { type: String, required: true },
          },
          { _id: false, strict: 'throw' },
        ),
      },
      params: { type: [String], default: [] },
      origin: {
        kind: { type: String, enum: ['campaign', 'inbox', 'single', 'inbound'], required: true },
        refId: { type: Schema.Types.ObjectId },
        recipientId: { type: Schema.Types.ObjectId },
        userId: { type: String },
      },
      idempotencyKey: { type: String, required: true },
      status: { type: String, enum: [...MESSAGE_STATUSES, 'received'], required: true },
      statusHistory: {
        type: [{ status: String, at: Date, providerAt: Date, _id: false }],
        default: [],
      },
      providerMessageId: { type: String },
      providerAt: { type: Date },
      error: { class: { type: String }, code: { type: String } },
      billing: {
        type: new Schema<MessageBilling>(
          {
            pricingVersionId: { type: Schema.Types.ObjectId, required: true },
            category: { type: String, required: true },
            market: { type: String, required: true },
            pricePaise: { type: Schema.Types.BigInt, required: true },
            billable: { type: Boolean },
            providerCategory: { type: String },
            chargedPaise: { type: Schema.Types.BigInt },
            settlementState: {
              type: String,
              enum: ['none', 'pending', 'settled', 'released'],
              required: true,
              default: 'none',
            },
            reservationId: { type: Schema.Types.ObjectId },
          },
          { _id: false, strict: 'throw' },
        ),
      },
      dispatch: {
        attemptAt: { type: Date },
        leaseId: { type: String },
        callbackData: { type: String },
      },
      version: { type: Number, required: true, default: 0 },
    },
    { ...opts, collection: 'messages' },
  );
  s.index({ organizationId: 1, idempotencyKey: 1 }, { unique: true }); // MSG-007
  s.index(
    { provider: 1, providerMessageId: 1 },
    { unique: true, partialFilterExpression: { providerMessageId: { $type: 'string' } } },
  );
  s.index({ 'dispatch.callbackData': 1 });
  s.index({ organizationId: 1, 'origin.refId': 1, status: 1 });
  s.index({ organizationId: 1, contactId: 1, numberId: 1, createdAt: -1 }); // threads (5g)
  s.index({ organizationId: 1, conversationId: 1, direction: 1, providerAt: 1 }); // unread (5g-S04)
  s.index({ organizationId: 1, 'media.assetId': 1 }, { sparse: true }); // media (5h)
  s.index(
    { organizationId: 1, 'billing.settlementState': 1 },
    { partialFilterExpression: { 'billing.settlementState': 'pending' } },
  );
  s.plugin(tenantGuardPlugin, { modelName: 'Message', collectionName: 'messages' });
  return s;
}

function parkedSchema() {
  const s = new Schema<ParkedStatusDoc>(
    {
      provider: { type: String, required: true },
      providerMessageId: { type: String, required: true },
      callbackData: { type: String },
      organizationId: { type: Schema.Types.ObjectId, required: true },
      numberId: { type: Schema.Types.ObjectId, required: true },
      event: { type: Schema.Types.Mixed, required: true },
      firstSeenAt: { type: Date, required: true },
      attempts: { type: Number, required: true, default: 0 },
      flaggedAt: { type: Date },
    },
    { versionKey: false, strict: 'throw', collection: 'parked_status_events', minimize: false },
  );
  s.index({ provider: 1, providerMessageId: 1 });
  s.index({ firstSeenAt: 1 }, { expireAfterSeconds: 7 * 24 * 3600 }); // cleanup only
  return s;
}

export function registerCampaignModels(conn: Connection): CampaignModels {
  const get = <T>(name: string, schema: () => Schema<T>): Model<T> =>
    (conn.models[name] as Model<T> | undefined) ?? conn.model<T>(name, schema());
  return {
    Campaign: get('Campaign', campaignSchema),
    CampaignRecipient: get('CampaignRecipient', recipientSchema),
    Message: get('Message', messageSchema),
    ParkedStatus: get('ParkedStatus', parkedSchema),
  };
}

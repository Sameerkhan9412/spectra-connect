import { Schema, type Connection, type Model, type Types } from 'mongoose';
import { tenantGuardPlugin } from '../tenant-guard';

/** Inbox persistence (DATA_MODEL §3.4): conversations, notes, quick replies, realtime events. */

export const CONVERSATION_STATUSES = ['open', 'pending', 'resolved'] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

export interface ConversationDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  contactId: Types.ObjectId;
  numberId: Types.ObjectId;
  status: ConversationStatus;
  assigneeId?: string;
  lastMessageAt: Date;
  /** Latest customer message (or call) time: the 24 h service window starts here (MSG-001). */
  lastInboundAt?: Date;
  lastPreview?: string;
  lastDirection?: 'in' | 'out';
  lastOutboundBy?: { userId: string; at: Date };
  /** Per-user read marks (INBOX-009): userId → time read. */
  readBy: Record<string, Date>;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface InboxNoteDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  conversationId: Types.ObjectId;
  body: string;
  authorId: string;
  createdAt: Date;
}

export interface QuickReplyDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  shortcut: string;
  body: string;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

/** Realtime fan-out records (ADR-005): IDs only, kept 10 minutes. */
export interface RealtimeEventDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  kind: string;
  conversationId?: Types.ObjectId;
  messageId?: Types.ObjectId;
  at: Date;
}

export interface InboxModels {
  Conversation: Model<ConversationDoc>;
  InboxNote: Model<InboxNoteDoc>;
  QuickReply: Model<QuickReplyDoc>;
  RealtimeEvent: Model<RealtimeEventDoc>;
}

const opts = { timestamps: true, versionKey: false as const, strict: 'throw' as const };

function conversationSchema() {
  const s = new Schema<ConversationDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      contactId: { type: Schema.Types.ObjectId, required: true },
      numberId: { type: Schema.Types.ObjectId, required: true },
      status: { type: String, enum: CONVERSATION_STATUSES, required: true },
      assigneeId: { type: String },
      lastMessageAt: { type: Date, required: true },
      lastInboundAt: { type: Date },
      lastPreview: { type: String, maxlength: 140 },
      lastDirection: { type: String, enum: ['in', 'out'] },
      lastOutboundBy: { userId: { type: String }, at: { type: Date } },
      readBy: { type: Schema.Types.Mixed, default: {} },
      version: { type: Number, required: true, default: 0 },
    },
    { ...opts, collection: 'conversations', minimize: false },
  );
  s.index({ organizationId: 1, numberId: 1, contactId: 1 }, { unique: true });
  s.index({ organizationId: 1, status: 1, lastMessageAt: -1 });
  s.index({ organizationId: 1, assigneeId: 1, status: 1, lastMessageAt: -1 });
  s.plugin(tenantGuardPlugin, { modelName: 'Conversation', collectionName: 'conversations' });
  return s;
}

function noteSchema() {
  const s = new Schema<InboxNoteDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      conversationId: { type: Schema.Types.ObjectId, required: true },
      body: { type: String, required: true, maxlength: 2000 },
      authorId: { type: String, required: true },
    },
    {
      timestamps: { createdAt: true, updatedAt: false },
      versionKey: false,
      strict: 'throw',
      collection: 'notes',
    },
  );
  s.index({ organizationId: 1, conversationId: 1, createdAt: 1 });
  s.plugin(tenantGuardPlugin, { modelName: 'InboxNote', collectionName: 'notes' });
  return s;
}

function quickReplySchema() {
  const s = new Schema<QuickReplyDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      shortcut: { type: String, required: true, match: /^[a-z0-9_-]{1,30}$/ },
      body: { type: String, required: true, maxlength: 1000 },
      createdBy: { type: String, required: true },
    },
    { ...opts, collection: 'quick_replies' },
  );
  s.index({ organizationId: 1, shortcut: 1 }, { unique: true });
  s.plugin(tenantGuardPlugin, { modelName: 'QuickReply', collectionName: 'quick_replies' });
  return s;
}

function realtimeSchema() {
  const s = new Schema<RealtimeEventDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      kind: { type: String, required: true },
      conversationId: { type: Schema.Types.ObjectId },
      messageId: { type: Schema.Types.ObjectId },
      at: { type: Date, required: true },
    },
    { versionKey: false, strict: 'throw', collection: 'realtime_events' },
  );
  s.index({ organizationId: 1, _id: 1 });
  s.index({ at: 1 }, { expireAfterSeconds: 600 });
  s.plugin(tenantGuardPlugin, { modelName: 'RealtimeEvent', collectionName: 'realtime_events' });
  return s;
}

export function registerInboxModels(conn: Connection): InboxModels {
  const get = <T>(name: string, schema: () => Schema<T>): Model<T> =>
    (conn.models[name] as Model<T> | undefined) ?? conn.model<T>(name, schema());
  return {
    Conversation: get('Conversation', conversationSchema),
    InboxNote: get('InboxNote', noteSchema),
    QuickReply: get('QuickReply', quickReplySchema),
    RealtimeEvent: get('RealtimeEvent', realtimeSchema),
  };
}

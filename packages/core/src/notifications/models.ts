import { Schema, type Connection, type Model, type Types } from 'mongoose';
import { tenantGuardPlugin } from '../tenant-guard';

/**
 * In-app notifications (NOTIF-002): one row per recipient user and event, scoped to the
 * organization the event belongs to. Text is rendered once from the notice catalogue
 * (`@spectra/email`), never from raw payloads. Rows expire after 90 days (PLACEHOLDER retention).
 */
export interface NotificationDoc {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  userId: string;
  kind: string;
  title: string;
  body: string;
  /** App-relative link chosen by the catalogue. */
  link: string;
  /** Source event (outbox event ID): one row per user and event, so retries never duplicate. */
  dedupKey: string;
  createdAt: Date;
  readAt?: Date;
  email: { state: 'pending' | 'sent' | 'skipped' | 'failed'; at?: Date };
}

export interface NotificationModels {
  Notification: Model<NotificationDoc>;
}

/** Retention of in-app notifications (PLACEHOLDER, NEEDS LEGAL REVIEW with SRS §11). */
export const NOTIFICATION_RETENTION_DAYS = 90;

export function registerNotificationModels(conn: Connection): NotificationModels {
  const existing = conn.models.Notification as Model<NotificationDoc> | undefined;
  if (existing) return { Notification: existing };
  const s = new Schema<NotificationDoc>(
    {
      organizationId: { type: Schema.Types.ObjectId, required: true },
      userId: { type: String, required: true, maxlength: 64 },
      kind: { type: String, required: true, maxlength: 60 },
      title: { type: String, required: true, maxlength: 200 },
      body: { type: String, required: true, maxlength: 1200 },
      link: { type: String, required: true, maxlength: 200 },
      dedupKey: { type: String, required: true, maxlength: 120 },
      createdAt: { type: Date, required: true },
      readAt: { type: Date },
      email: {
        state: {
          type: String,
          enum: ['pending', 'sent', 'skipped', 'failed'],
          required: true,
        },
        at: { type: Date },
      },
    },
    { versionKey: false, strict: 'throw', collection: 'notifications' },
  );
  s.index({ organizationId: 1, userId: 1, dedupKey: 1 }, { unique: true });
  s.index({ organizationId: 1, userId: 1, createdAt: -1 });
  s.index({ createdAt: 1 }, { expireAfterSeconds: NOTIFICATION_RETENTION_DAYS * 24 * 3600 });
  s.plugin(tenantGuardPlugin, { modelName: 'Notification', collectionName: 'notifications' });
  return { Notification: conn.model<NotificationDoc>('Notification', s) };
}

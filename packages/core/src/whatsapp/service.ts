import { isDuplicateKeyError, trusted, withTxn } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import {
  mockProvisionNumber,
  type NormalizedEvent,
  type ProviderAccountRef,
  type ProviderName,
  type WhatsAppProvider,
} from '@spectra/whatsapp';
import { randomBytes } from 'node:crypto';
import { Types, type ClientSession, type Connection } from 'mongoose';
import { recordAudit } from '../audit';
import { assertCan } from '../authz/policy';
import type { ContactsDeps } from '../contacts/service';
import { currentContext, type RequestContext } from '../context';
import type { OutboxModel } from '../jobs/outbox';
import type { CoreModels } from '../models';
import type { SecretBox } from '../secret-box';
import type { WhatsAppModels, WhatsAppNumberDoc } from './models';

export interface WhatsAppDeps {
  conn: Connection;
  core: CoreModels;
  wa: WhatsAppModels;
  outbox: OutboxModel;
  /** Used by the webhook processor for inbound consent signals (CRM-009). */
  contacts: ContactsDeps;
  provider: WhatsAppProvider;
  providerName: ProviderName;
  box: SecretBox;
  now: () => Date;
  /** Verifies webhook signatures; with the mock provider it also signs simulated deliveries. */
  metaAppSecret: string;
  log?: { warn(obj: object, msg: string): void; info(obj: object, msg: string): void };
  /** Effects owned by other modules (campaigns, 5f), called inside the webhook transaction. */
  hooks?: WebhookHooks;
}

export interface WebhookHooks {
  messageStatus?: (
    session: ClientSession,
    ctx: RequestContext,
    mapping: { organizationId: Types.ObjectId; numberId: Types.ObjectId },
    change: Extract<NormalizedEvent, { kind: 'message_status' }>,
  ) => Promise<'applied' | 'parked' | 'ignored'>;
  inboundMessage?: (
    session: ClientSession,
    ctx: RequestContext,
    mapping: { organizationId: Types.ObjectId; numberId: Types.ObjectId },
    change: Extract<NormalizedEvent, { kind: 'inbound_message' }>,
  ) => Promise<'applied' | 'duplicate' | 'ignored'>;
  /** TPL-005 (5h): a media header must reference an available library file of that kind. */
  headerMediaOk?: (
    organizationId: Types.ObjectId,
    assetId: string,
    type: 'image' | 'video' | 'document',
  ) => Promise<boolean>;
  templateCategoryChanged?: (
    session: ClientSession,
    organizationId: Types.ObjectId,
    templateId: Types.ObjectId,
  ) => Promise<number>;
}

/** Numbers that still map to the organization (WA-004 partial index). */
const liveStatus = () => trusted({ $in: ['connected', 'restricted'] }) as unknown as 'connected';

function oid(id: string): Types.ObjectId {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'Number not found');
  return new Types.ObjectId(id);
}

/** Client-safe view of a number (no tokens, WA-005). */
export function numberView(n: WhatsAppNumberDoc) {
  return {
    id: n._id.toString(),
    displayPhone: n.displayPhone,
    /** Provider identifier (not a secret; shown for support and webhook troubleshooting). */
    phoneNumberId: n.phoneNumberId,
    verifiedName: n.verifiedName ?? null,
    status: n.status,
    providerStatus: n.providerStatus ?? null,
    qualityRating: n.qualityRating ?? null,
    messagingLimit: n.portfolioMessagingLimit ?? null,
    nameStatus: n.nameStatus ?? null,
    throughputLimitMps: n.throughputLimitMps,
    healthSyncedAt: n.healthSyncedAt ?? null,
    lastProviderEvent: n.lastProviderEvent ?? null,
    provider: n.provider,
  };
}

/** WA-009 / BR-011: sending needs CONNECTED (M11); anything else is restricted. */
function statusFromHealth(providerStatus: string): 'connected' | 'restricted' {
  return providerStatus.toUpperCase() === 'CONNECTED' ? 'connected' : 'restricted';
}

/**
 * Connects the mock provider's synthetic test number (WA-003 in development only). Embedded
 * Signup for real numbers needs App Review and PG-1, so it is not available yet. One number per
 * organization in R1 (WA-013 behind a flag); the unique indexes decide concurrent connects (WA-004).
 */
export async function connectMockNumber(deps: WhatsAppDeps) {
  const ctx = currentContext();
  const { actor, tenant } = assertCan(ctx, 'whatsapp.manage');
  if (deps.providerName !== 'mock') {
    throw new AppError('CONFLICT', 'Connecting real numbers is not available yet');
  }
  const p = mockProvisionNumber(tenant.organizationId.toString());
  const acc: ProviderAccountRef = {
    provider: 'mock',
    wabaId: p.wabaId,
    phoneNumberId: p.phoneNumberId,
  };
  const health = await deps.provider.getNumberHealth(acc); // external call outside the transaction
  const now = deps.now();
  try {
    return await withTxn(deps.conn, async (session) => {
      const existing = await deps.wa.WhatsAppNumber.exists({
        organizationId: tenant.organizationId,
        status: liveStatus(),
      }).session(session);
      if (existing) throw new AppError('CONFLICT', 'A number is already connected');
      const accountId = new Types.ObjectId();
      await deps.wa.WhatsAppAccount.create(
        [
          {
            _id: accountId,
            organizationId: tenant.organizationId,
            provider: 'mock',
            wabaId: p.wabaId,
            businessId: p.businessId,
            // Synthetic token, stored the way a real one would be (WA-005).
            accessTokenEnc: deps.box.encrypt(`mock-${randomBytes(16).toString('hex')}`),
            status: 'active',
            connectedBy: actor.userId,
          },
        ],
        { session },
      );
      const [num] = await deps.wa.WhatsAppNumber.create(
        [
          {
            organizationId: tenant.organizationId,
            accountId,
            provider: 'mock',
            phoneNumberId: p.phoneNumberId,
            displayPhone: health.displayPhone,
            ...(health.verifiedName ? { verifiedName: health.verifiedName } : {}),
            qualityRating: health.qualityRating,
            providerStatus: health.status,
            ...(health.messagingLimit ? { portfolioMessagingLimit: health.messagingLimit } : {}),
            ...(health.nameStatus ? { nameStatus: health.nameStatus } : {}),
            status: statusFromHealth(health.status),
            healthSyncedAt: now,
          },
        ],
        { session },
      );
      await recordAudit(
        deps.core,
        ctx!,
        {
          action: 'whatsapp.connected',
          target: { kind: 'whatsapp_number', id: num!._id.toString() },
          diff: { provider: 'mock' },
        },
        session,
        now,
      );
      return numberView(num!.toObject());
    });
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new AppError('CONFLICT', 'This number is already connected to an organization');
    }
    throw err;
  }
}

export async function listNumbers(deps: WhatsAppDeps) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'whatsapp.view');
  const docs = await deps.wa.WhatsAppNumber.find({
    organizationId: tenant.organizationId,
    status: liveStatus(),
  })
    .sort({ createdAt: 1 })
    .lean();
  return docs.map(numberView);
}

/** WA-009: re-reads health from the provider (also run periodically from 5i). */
export async function refreshNumberHealth(deps: WhatsAppDeps, args: { numberId: string }) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'whatsapp.manage');
  const num = await deps.wa.WhatsAppNumber.findOne({
    _id: oid(args.numberId),
    organizationId: tenant.organizationId,
    status: liveStatus(),
  }).lean();
  if (!num) throw new AppError('NOT_FOUND', 'Number not found');
  const acc = await accountRef(deps, tenant.organizationId, num.accountId, num.phoneNumberId);
  const health = await deps.provider.getNumberHealth(acc);
  await deps.wa.WhatsAppNumber.updateOne(
    // 5d-07: only while still mapped (and unchanged), so a concurrent disconnect wins.
    {
      _id: num._id,
      organizationId: tenant.organizationId,
      status: liveStatus(),
      version: num.version,
    },
    {
      $set: {
        qualityRating: health.qualityRating,
        providerStatus: health.status,
        status: statusFromHealth(health.status),
        healthSyncedAt: deps.now(),
        ...(health.messagingLimit ? { portfolioMessagingLimit: health.messagingLimit } : {}),
        ...(health.nameStatus ? { nameStatus: health.nameStatus } : {}),
      },
      $inc: { version: 1 },
    },
  );
}

/**
 * WA-010: disconnect stops sends and keeps history. Needs recent re-authentication
 * (PERMISSION_MATRIX). Pausing campaigns that use the number arrives with campaigns (5f).
 */
export async function disconnectNumber(deps: WhatsAppDeps, args: { numberId: string }) {
  const ctx = currentContext();
  const now = deps.now();
  const { tenant } = assertCan(ctx, 'whatsapp.manage', { reauth: true, now });
  await withTxn(deps.conn, async (session) => {
    const num = await deps.wa.WhatsAppNumber.findOneAndUpdate(
      {
        _id: oid(args.numberId),
        organizationId: tenant.organizationId,
        status: liveStatus(),
      },
      { $set: { status: 'disconnected' }, $inc: { version: 1 } },
      { session },
    ).lean();
    if (!num) throw new AppError('NOT_FOUND', 'Number not found');
    await deps.wa.WhatsAppAccount.updateOne(
      { _id: num.accountId, organizationId: tenant.organizationId, status: 'active' },
      {
        $set: { status: 'disconnected', disconnectedAt: now },
        $unset: { accessTokenEnc: '' },
        $inc: { version: 1 },
      },
      { session },
    );
    await recordAudit(
      deps.core,
      ctx!,
      { action: 'whatsapp.disconnected', target: { kind: 'whatsapp_number', id: args.numberId } },
      session,
      now,
    );
  });
}

/** Builds the adapter reference for an account; the token is decrypted in memory only. */
export async function accountRef(
  deps: WhatsAppDeps,
  organizationId: Types.ObjectId,
  accountId: Types.ObjectId,
  phoneNumberId?: string,
): Promise<ProviderAccountRef> {
  const acc = await deps.wa.WhatsAppAccount.findOne({
    _id: accountId,
    organizationId,
    status: 'active',
  }).lean();
  if (!acc) throw new AppError('CONFLICT', 'WhatsApp is not connected');
  return {
    provider: acc.provider,
    wabaId: acc.wabaId,
    ...(phoneNumberId ? { phoneNumberId } : {}),
    ...(acc.accessTokenEnc ? { accessToken: deps.box.decryptString(acc.accessTokenEnc) } : {}),
  };
}

/** The organization's active account, if any (templates need it). */
export async function activeAccount(deps: WhatsAppDeps, organizationId: Types.ObjectId) {
  return deps.wa.WhatsAppAccount.findOne({ organizationId, status: 'active' }).lean();
}

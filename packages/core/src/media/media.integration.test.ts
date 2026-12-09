/** 5h integration tests: media uploads, scanning, delivery, inbound media, attachments, template header media. Synthetic data only. */
import { createDbConnection } from '@spectra/database';
import { clearCollections, startTestReplSet } from '@spectra/database/testing';
import { loadCheckEnv } from '../../../../scripts/load-local-env.mjs';
import { MockPaymentsProvider } from '@spectra/payments';
import type { AppError } from '@spectra/shared-types';
import {
  EICAR,
  memoryMockMediaStore,
  MOCK_SCANNER_OUTAGE_MARKER,
  MockMediaStorage,
  MockScanner,
  CloudinaryStorage,
  parseCloudinaryUrl,
} from '@spectra/media';
import { syntheticClip } from '@spectra/media/synthetic';
import {
  metaInboundMediaPayload,
  metaInboundTextPayload,
  mockProvisionNumber,
  MockWhatsAppProvider,
  signMetaBody,
} from '@spectra/whatsapp';
import { randomBytes } from 'node:crypto';
import { Types, type Connection } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../authz/roles';
import { mockPaymentEmitter, mongoMockPaymentStore, simulateMockCheckout } from '../billing/mock';
import { registerBillingModels, type BillingModels } from '../billing/models';
import { createRechargeOrder, createSubscriptionOrder } from '../billing/payments';
import { seedSyntheticPricing } from '../billing/pricing';
import { balancesOf, type BillingDeps } from '../billing/wallet';
import { createCampaignDeps } from '../campaigns/factory';
import { registerContactModels } from '../contacts/models';
import { createContact, eraseContact, recordOptIn, type ContactsDeps } from '../contacts/service';
import { createCampaign, launchCampaign } from '../campaigns/service';
import { getCampaign } from '../campaigns/views';
import { runWithContext, systemTenantContext, type RequestContext } from '../context';
import { createJobHandlers } from '../jobs/handlers';
import { registerOutboxModel, runDueEvents, type OutboxModel } from '../jobs/outbox';
import { registerCoreModels, type CoreModels } from '../models';
import { createSecretBox } from '../secret-box';
import { onCrossTenantAccess } from '../tenant-guard';
import {
  acceptInvitation,
  createOrganization,
  inviteMember,
  resolveTenant,
  type TenancyDeps,
} from '../tenancy/service';
import { registerWhatsAppModels, type WhatsAppModels } from '../whatsapp/models';
import { connectMockNumber, type WhatsAppDeps } from '../whatsapp/service';
import { createTemplate, deleteTemplate, submitTemplate } from '../whatsapp/templates';
import { ingestMetaWebhook } from '../whatsapp/webhooks';
import { createInboxDeps } from '../inbox/factory';
import { mongoMockMediaStore } from './adapters';
import { createMediaDeps } from './factory';
import {
  confirmUpload,
  createUploadIntent,
  deleteMedia,
  listMedia,
  mediaStatus,
  readMediaContent,
  runMediaMaintenance,
  type MediaDeps,
} from './service';
import {
  getConversation,
  listConversations,
  sendReply,
  sendTemplate,
  type InboxDeps,
} from '../inbox/service';

let stop: () => Promise<void>;
let conn: Connection;
let core: CoreModels;
let wa: WhatsAppModels;
let billingModels: BillingModels;
let outbox: OutboxModel;
let tenancy: TenancyDeps;
let contacts: ContactsDeps;
let waDeps: WhatsAppDeps;
let billing: BillingDeps;
let deps: InboxDeps;
let media: MediaDeps;
/** Set only by the live Cloudinary tests (SPECTRA_CLOUDINARY_LIVE=1). */
let activeMedia: MediaDeps | undefined;
const memStore = memoryMockMediaStore();
const storage = new MockMediaStorage(memStore, 'media-test-secret-000000', '/u', () => clock);
let clock: Date;
const APP_SECRET = 'test-meta-app-secret-5h-not-real';
const box = createSecretBox({ id: 't1', key: randomBytes(32) });

beforeAll(async () => {
  const rs = await startTestReplSet();
  stop = rs.stop;
  conn = await createDbConnection(rs.uri, { autoIndex: true });
  core = registerCoreModels(conn);
  const contactModels = registerContactModels(conn);
  wa = registerWhatsAppModels(conn);
  billingModels = registerBillingModels(conn);
  outbox = registerOutboxModel(conn);
  const now = () => clock;
  const tokenKey = 'media-5h-token-key-'.padEnd(40, 'k');
  tenancy = { conn, models: core, now, tokenKey, onAccessReduced: () => Promise.resolve() };
  contacts = {
    conn,
    core,
    contacts: contactModels,
    now,
    tokenKey,
    outbox,
    box,
    contactQuota: 1000,
  };
  waDeps = {
    conn,
    core,
    wa,
    outbox,
    contacts,
    provider: new MockWhatsAppProvider('test'),
    providerName: 'mock',
    box,
    now,
    metaAppSecret: APP_SECRET,
  };
  billing = {
    conn,
    core,
    billing: billingModels,
    outbox,
    webhooks: wa.WebhookEvent,
    payments: new MockPaymentsProvider(
      mongoMockPaymentStore(billingModels.MockPaymentState),
      mockPaymentEmitter(outbox, now, 0),
      now,
    ),
    box,
    now,
    config: {
      gstRateBps: 1800,
      rechargeMinPaise: 50_000n,
      rechargeMaxPaise: 10_000_000n,
      planPricePaise: 199_900n,
      allowSyntheticPricing: true,
      production: false,
      webhookSecret: 'whsec_test_5g_not_real_000000',
    },
  };
  const c = createCampaignDeps(waDeps, billing);
  c.mockStatusDelayMs = 0;
  deps = createInboxDeps(waDeps, c, { allowSimulation: true });
  media = createMediaDeps(waDeps, c, deps, {
    storage,
    scanner: new MockScanner(),
    env: 'test',
    quotaBytes: 64 * 1024,
    storageMaxBytes: 15 * 1024 * 1024,
  });
  await conn.syncIndexes();
  onCrossTenantAccess(() => undefined);
});

afterAll(async () => {
  await conn?.close();
  await stop?.();
});

beforeEach(async () => {
  clock = new Date('2026-12-03T10:00:00Z');
  await clearCollections(conn);
  await seedSyntheticPricing(billing, {
    actor: { kind: 'system', job: 'seed' },
    correlationId: 't',
  });
});

const handlers = () =>
  createJobHandlers({
    wa: waDeps,
    tenancy,
    billing,
    campaigns: deps.c,
    inbox: deps,
    media: activeMedia ?? media,
  });
async function drain(max = 60) {
  for (let i = 0; i < max; i++) {
    const r = await runDueEvents(outbox, handlers(), () => clock);
    if (r.ran === 0) return;
  }
  throw new Error('outbox did not drain');
}
const ctxFor = (userId: string, tenant?: RequestContext['tenant']): RequestContext => ({
  actor: {
    kind: 'user',
    userId,
    sessionId: `s-${userId}`,
    emailVerified: true,
    mfaVerified: true,
    reauthAt: clock,
  },
  ...(tenant ? { tenant } : {}),
  correlationId: 't',
});
async function as<T>(userId: string, orgId: Types.ObjectId, fn: () => Promise<T>) {
  const r = await resolveTenant(tenancy, userId, orgId.toString(), 't');
  if (!r) throw new Error(`no membership for ${userId}`);
  return runWithContext(ctxFor(userId, r.tenant), fn);
}
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: AppError) => e.code,
  );
const key = () => `k${randomBytes(8).toString('hex')}`;
async function addMember(orgId: Types.ObjectId, owner: string, userId: string, role: Role) {
  const { token } = await as(owner, orgId, () =>
    inviteMember(tenancy, { email: `${userId}@example.test`, role }),
  );
  await acceptInvitation(tenancy, {
    token,
    userId,
    email: `${userId}@example.test`,
    emailVerified: true,
    correlationId: 't',
  });
}
async function wallet(org: Types.ObjectId) {
  return balancesOf(
    (await runWithContext(systemTenantContext('t', org, 't'), () =>
      billingModels.Wallet.findOne({ organizationId: org }).lean(),
    ))!,
  );
}

async function readyOrg(owner: string) {
  const { organizationId: org } = await runWithContext(ctxFor(owner), () =>
    createOrganization(tenancy, { name: `Org ${owner}`, contactEmail: `${owner}@example.test` }),
  );
  const sub = await as(owner, org, () =>
    createSubscriptionOrder(billing, { clientRequestKey: key() }),
  );
  await as(owner, org, () =>
    simulateMockCheckout(billing, { orderId: sub.order.id, outcome: 'success' }),
  );
  const rc = await as(owner, org, () =>
    createRechargeOrder(billing, { creditAmountPaise: '50000', clientRequestKey: key() }),
  );
  await as(owner, org, () =>
    simulateMockCheckout(billing, { orderId: rc.order.id, outcome: 'success' }),
  );
  await as(owner, org, () => connectMockNumber(waDeps));
  const { templateId } = await as(owner, org, () =>
    createTemplate(waDeps, {
      name: 'order_update_5h',
      language: 'en',
      category: 'utility',
      body: 'Hi {{1}}, your order is ready.',
      examples: ['Asha'],
    }),
  );
  await as(owner, org, () => submitTemplate(waDeps, { templateId }));
  await drain();
  return { org, templateId, ids: mockProvisionNumber(org.toString()) };
}

async function inbound(
  ids: { wabaId: string; phoneNumberId: string },
  from: string,
  text: string,
  extra: Record<string, unknown> = {},
) {
  const payload = metaInboundTextPayload({
    wabaId: ids.wabaId,
    phoneNumberId: ids.phoneNumberId,
    from,
    id: `wamid.IN${randomBytes(6).toString('hex')}`,
    text,
    at: clock,
  }) as {
    entry: {
      changes: {
        value: { messages: Record<string, unknown>[]; contacts: Record<string, unknown>[] };
      }[];
    }[];
  };
  Object.assign(payload.entry[0]!.changes[0]!.value.messages[0]!, extra);
  const body = Buffer.from(JSON.stringify(payload));
  await ingestMetaWebhook(waDeps, body, signMetaBody(body, APP_SECRET));
  await drain();
  return payload;
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const PDF = Buffer.from('%PDF-1.4\n% synthetic test document\n');
const sys = <T>(org: Types.ObjectId, fn: () => Promise<T>) =>
  runWithContext(systemTenantContext('t', org, 't'), fn);
const assetDoc = (org: Types.ObjectId, id: string) =>
  sys(org, () =>
    media.media.MediaAsset.findOne({ _id: new Types.ObjectId(id), organizationId: org }).lean(),
  );

async function upload(
  user: string,
  org: Types.ObjectId,
  filename: string,
  data: Buffer,
  category: 'library' | 'attachment' = 'library',
) {
  const intent = await as(user, org, () =>
    createUploadIntent(media, { category, filename, bytes: data.length }),
  );
  const accepted = await storage.acceptUpload(intent.fields, data);
  const confirmed = accepted.ok
    ? await as(user, org, () => confirmUpload(media, intent.assetId))
    : null;
  await drain();
  return { id: intent.assetId, intent, accepted, confirmed };
}

describe('media pipeline (MEDIA-001…012)', () => {
  it('the MongoDB-backed mock store round-trips bytes exactly', async () => {
    const store = mongoMockMediaStore(conn);
    const big = Buffer.alloc(300_000, 7);
    big[0] = 1;
    await store.put({
      publicId: 'test/x/library/1',
      resourceType: 'image',
      format: 'png',
      data: PNG,
    });
    await store.put({
      publicId: 'test/x/library/2',
      resourceType: 'raw',
      format: 'pdf',
      data: big,
    });
    expect((await store.get('test/x/library/1'))!.data.equals(PNG)).toBe(true);
    expect((await store.get('test/x/library/2'))!.data.equals(big)).toBe(true);
    await store.delete('test/x/library/1');
    expect(await store.get('test/x/library/1')).toBeNull();
  });

  it('signed upload → server confirmation → quarantine → scan → available; served only after the scan', async () => {
    const { org } = await readyOrg('m1');
    const intent = await as('m1', org, () =>
      createUploadIntent(media, { category: 'library', filename: 'Banner.PNG', bytes: PNG.length }),
    );
    expect(intent.fields).toMatchObject({ type: 'authenticated', allowed_formats: 'png' });
    expect(intent.fields.public_id).toBe(`test/${org.toString()}/library/${intent.assetId}`);
    expect(await code(as('m1', org, () => readMediaContent(media, intent.assetId)))).toBe(
      'CONFLICT',
    );
    expect(await code(as('m1', org, () => confirmUpload(media, intent.assetId)))).toBe('CONFLICT'); // nothing arrived
    expect(await storage.acceptUpload(intent.fields, PNG)).toEqual({ ok: true });
    const v = await as('m1', org, () => confirmUpload(media, intent.assetId));
    expect(v.status).toBe('quarantined');
    expect(v.statusLabel).toBe('Checking file');
    expect(await code(as('m1', org, () => readMediaContent(media, intent.assetId)))).toBe(
      'CONFLICT',
    );
    await drain();
    const ready = await as('m1', org, () => mediaStatus(media, intent.assetId));
    expect(ready).toMatchObject({
      status: 'available',
      statusLabel: 'Ready',
      name: 'Banner.PNG',
      bytes: PNG.length,
    });
    const content = await as('m1', org, () => readMediaContent(media, intent.assetId));
    expect(content.mime).toBe('image/png');
    expect(content.filename).toBe('Banner.png');
    expect(content.data.equals(PNG)).toBe(true);
    const list = await as('m1', org, () => listMedia(media, {}));
    expect(list.assets).toHaveLength(1);
    expect(list.storage.used).toBe(PNG.length);
  });

  it('rejects content that does not match, malware, and keeps files quarantined while the scanner is down', async () => {
    const { org } = await readyOrg('m2');
    // Declared PNG, actually a PDF: refused at upload by the signed format constraint.
    const wrong = await upload('m2', org, 'photo.png', PDF);
    expect(wrong.accepted).toEqual({ ok: false, reason: 'format' });
    // Malware (EICAR test file) → rejected, storage object deleted, audit entry.
    const bad = await upload('m2', org, 'invoice.pdf', Buffer.concat([PDF, Buffer.from(EICAR)]));
    const badDoc = await assetDoc(org, bad.id);
    expect(badDoc).toMatchObject({
      status: 'rejected',
      rejectReason: 'Malware detected',
      storageDeleted: true,
    });
    expect(badDoc!.scan.verdict).toBe('infected');
    expect(await storage.getAsset(badDoc!.publicId)).toBeNull();
    expect(await code(as('m2', org, () => readMediaContent(media, bad.id)))).toBe('CONFLICT');
    // Scanner outage → stays quarantined (fail-closed), retried, alerted after 1 h, never deleted.
    const out = await upload(
      'm2',
      org,
      'notes.pdf',
      Buffer.concat([PDF, Buffer.from(MOCK_SCANNER_OUTAGE_MARKER)]),
    );
    let d = (await assetDoc(org, out.id))!;
    expect(d.status).toBe('quarantined');
    expect(d.scan.lastError).toContain('scanner');
    clock = new Date(clock.getTime() + 2 * 3600_000);
    const m = await runMediaMaintenance(media);
    expect(m).toMatchObject({ expired: 1, requeued: 1, alerted: 1, errors: 0 }); // expired: the refused upload's intent
    await drain();
    d = (await assetDoc(org, out.id))!;
    expect(d.status).toBe('quarantined');
    expect(d.scan.attempts).toBe(2);
    expect(d.scan.alertedAt).toBeDefined();
    expect(await storage.getAsset(d.publicId)).not.toBeNull();
  });

  it('enforces type, size, quota and role rules; abandoned uploads expire', async () => {
    const { org } = await readyOrg('m3');
    await addMember(org, 'm3', 'agent3', 'support_agent');
    await addMember(org, 'm3', 'mk3', 'marketer');
    await addMember(org, 'm3', 'mk3b', 'marketer');
    const intent = (
      filename: string,
      bytes: number,
      category: 'library' | 'attachment' = 'library',
    ) => createUploadIntent(media, { category, filename, bytes });
    expect(await code(as('m3', org, () => intent('logo.svg', 100)))).toBe('VALIDATION_FAILED');
    expect(await code(as('m3', org, () => intent('page.html', 100, 'attachment')))).toBe(
      'VALIDATION_FAILED',
    );
    expect(await code(as('m3', org, () => intent('big.jpg', 6 * 1024 * 1024)))).toBe(
      'VALIDATION_FAILED',
    );
    expect(await code(as('m3', org, () => intent('a.pdf', 70 * 1024)))).toBe('CONFLICT'); // quota 64 KB
    expect(await code(as('agent3', org, () => intent('a.png', 100)))).toBe('FORBIDDEN');
    expect(await code(as('agent3', org, () => listMedia(media, { category: 'library' })))).toBe(
      'FORBIDDEN',
    );
    // Marketers delete only their own uploads; support agents cannot delete.
    const mine = await upload('mk3', org, 'mine.png', PNG);
    expect(await code(as('mk3b', org, () => deleteMedia(media, mine.id)))).toBe('FORBIDDEN');
    expect(await code(as('agent3', org, () => deleteMedia(media, mine.id)))).toBe('FORBIDDEN');
    // Another organization never sees it.
    const other = await readyOrg('m3x');
    expect(await code(as('m3x', other.org, () => readMediaContent(media, mine.id)))).toBe(
      'NOT_FOUND',
    );
    expect(await code(as('m3x', other.org, () => deleteMedia(media, mine.id)))).toBe('NOT_FOUND');
    await as('mk3', org, () => deleteMedia(media, mine.id));
    await drain();
    expect(await assetDoc(org, mine.id)).toMatchObject({ status: 'deleted', storageDeleted: true });
    // An intent never uploaded expires after 1 h and its object is removed.
    const late = await as('m3', org, () => intent('late.png', PNG.length));
    await storage.acceptUpload(late.fields, PNG);
    clock = new Date(clock.getTime() + 61 * 60_000);
    expect(await code(as('m3', org, () => confirmUpload(media, late.assetId)))).toBe('CONFLICT');
    await drain();
    expect(await assetDoc(org, late.assetId)).toMatchObject({
      status: 'expired',
      storageDeleted: true,
    });
  });

  it('R58: the media service refuses the simulated scanner in staging and production', () => {
    for (const env of ['staging', 'production']) {
      expect(() =>
        createMediaDeps(waDeps, deps.c, deps, {
          storage,
          scanner: new MockScanner(),
          env,
          quotaBytes: 1,
          storageMaxBytes: 1,
        }),
      ).toThrow(/simulated scanner/);
    }
  });

  it('6e review: racing intents cannot exceed the quota; an object re-created after deletion is swept', async () => {
    const { org } = await readyOrg('m3r');
    await addMember(org, 'm3r', 'mk3r', 'marketer');
    // Quota is 64 KB: eight racing 30 KB intents may admit at most two.
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        code(
          as(i % 2 ? 'm3r' : 'mk3r', org, () =>
            createUploadIntent(media, {
              category: 'library',
              filename: `r${i}.pdf`,
              bytes: 30 * 1024,
            }),
          ),
        ),
      ),
    );
    expect(results.filter((r) => r === 'ok').length).toBeLessThanOrEqual(2);
    expect((await as('m3r', org, () => listMedia(media, {}))).storage.used).toBeLessThanOrEqual(
      64 * 1024,
    );
    // Delete while the signed upload is still valid, then re-post the signed fields.
    const intent = await as('m3r', org, () =>
      createUploadIntent(media, { category: 'library', filename: 'x.png', bytes: PNG.length }),
    ).catch(() => null);
    if (!intent) return; // the racing intents filled the quota: the deletion path is covered below
    await as('m3r', org, () => deleteMedia(media, intent.assetId));
    await drain();
    expect(await storage.acceptUpload(intent.fields, PNG)).toEqual({ ok: true }); // signature still valid
    expect(await storage.getAsset((await assetDoc(org, intent.assetId))!.publicId)).not.toBeNull();
    await runMediaMaintenance(media);
    expect(await storage.getAsset((await assetDoc(org, intent.assetId))!.publicId)).toBeNull();
  });

  it('inbound media is downloaded, stored privately, scanned; infected and expired media never reach the inbox', async () => {
    const { org, ids } = await readyOrg('m4');
    const send = async (mediaId: string, kind: 'image' | 'document', id: string) => {
      const p = metaInboundMediaPayload({
        wabaId: ids.wabaId,
        phoneNumberId: ids.phoneNumberId,
        from: '919876543270',
        id,
        mediaId,
        kind,
        caption: 'see this',
        at: clock,
      });
      const b = Buffer.from(JSON.stringify(p));
      await ingestMetaWebhook(waDeps, b, signMetaBody(b, APP_SECRET));
      await drain();
    };
    await send('media.photo1', 'image', 'wamid.M1');
    await send('media.eicar1', 'document', 'wamid.M2');
    await send('media.gone1', 'image', 'wamid.M3');
    await send('media.photo1', 'image', 'wamid.M1'); // webhook retry: deduplicated
    const conv = (await as('m4', org, () => listConversations(deps, {}))).conversations[0]!;
    const v = await as('m4', org, () => getConversation(deps, conv.id));
    const ms = v.messages.filter((m) => m.direction === 'in');
    expect(ms).toHaveLength(3);
    expect(ms[0]!.media).toMatchObject({ kind: 'image', status: 'available' });
    expect(ms[0]!.body).toBe('see this');
    expect(ms[1]!.media).toMatchObject({ status: 'rejected' });
    expect(ms[2]!.media).toMatchObject({ error: 'unavailable', assetId: null });
    const photo = await as('m4', org, () => readMediaContent(media, ms[0]!.media!.assetId!));
    expect(photo.mime).toBe('image/png');
    expect(
      await sys(org, () => media.media.MediaAsset.countDocuments({ organizationId: org })),
    ).toBe(2);
    // Erasure removes the person's files.
    await as('m4', org, () => eraseContact(contacts, { contactId: v.contact!.id }));
    await drain();
    const left = await sys(org, () => media.media.MediaAsset.find({ organizationId: org }).lean());
    expect(
      left.every((a) => a.status === 'deleted' && a.storageDeleted && a.originalName === 'file'),
    ).toBe(true);
  });

  it('D-070: media without a provider checksum is recorded as such and still quarantined first', async () => {
    const { org, ids } = await readyOrg('m4c');
    const provider = waDeps.provider;
    const original = provider.downloadMedia.bind(provider);
    const statuses: string[] = [];
    provider.downloadMedia = async (...args) => ({
      ...(await original(...args)),
      providerChecksum: 'absent' as const,
    });
    try {
      const p = metaInboundMediaPayload({
        wabaId: ids.wabaId,
        phoneNumberId: ids.phoneNumberId,
        from: '919876543271',
        id: 'wamid.C1',
        mediaId: 'media.photo2',
        kind: 'image',
        caption: 'no checksum',
        at: clock,
      });
      const b = Buffer.from(JSON.stringify(p));
      await ingestMetaWebhook(waDeps, b, signMetaBody(b, APP_SECRET));
      // Run only the download step first: the stored file must be quarantined, not available.
      for (let i = 0; i < 60; i++) {
        const a = await sys(org, () =>
          media.media.MediaAsset.findOne({ organizationId: org, category: 'inbound' }).lean(),
        );
        if (a) {
          statuses.push(a.status);
          break;
        }
        const r = await runDueEvents(outbox, handlers(), () => clock, { limit: 1 });
        if (r.ran === 0) break;
      }
      await drain();
    } finally {
      provider.downloadMedia = original;
    }
    expect(statuses[0]).toBe('quarantined');
    const a = await sys(org, () =>
      media.media.MediaAsset.findOne({ organizationId: org, category: 'inbound' }).lean(),
    );
    expect(a?.source?.providerChecksum).toBe('absent');
    // Available only because the scan and content check passed, not because of the checksum.
    expect(a?.status).toBe('available');
    expect(a?.scan?.verdict).toBe('clean');
  });

  it('attachments are sent only once scanned and charged like replies; template header media is required, cached and protected', async () => {
    const { org, ids } = await readyOrg('m5');
    await inbound(ids, '919876543280', 'Please send the brochure');
    const conv = (await as('m5', org, () => listConversations(deps, {}))).conversations[0]!;
    // Not yet scanned → refused.
    const intent = await as('m5', org, () =>
      createUploadIntent(media, {
        category: 'attachment',
        filename: 'brochure.pdf',
        bytes: PDF.length,
      }),
    );
    await storage.acceptUpload(intent.fields, PDF);
    await as('m5', org, () => confirmUpload(media, intent.assetId));
    expect(
      await code(
        as('m5', org, () =>
          sendReply(deps, {
            conversationId: conv.id,
            mediaAssetId: intent.assetId,
            text: 'Here it is',
            clientRequestKey: key(),
          }),
        ),
      ),
    ).toBe('CONFLICT');
    await drain();
    await as('m5', org, () =>
      sendReply(deps, {
        conversationId: conv.id,
        mediaAssetId: intent.assetId,
        text: 'Here it is',
        clientRequestKey: key(),
      }),
    );
    await drain();
    const v = await as('m5', org, () => getConversation(deps, conv.id));
    const out = v.messages.find((m) => m.direction === 'out')!;
    expect(out).toMatchObject({ type: 'document', status: 'delivered', body: 'Here it is' });
    expect(out.media).toMatchObject({
      kind: 'document',
      filename: 'brochure.pdf',
      status: 'available',
    });
    expect((await wallet(org)).available).toBe(50_000n - 10n);
    // Template with an image header: a ready library image is required.
    const { templateId } = await as('m5', org, () =>
      createTemplate(waDeps, {
        name: 'promo_header',
        language: 'en',
        category: 'utility',
        header: { type: 'image' },
        body: 'Hi {{1}}, here is your update.',
        examples: ['Asha'],
      }),
    );
    expect(await code(as('m5', org, () => submitTemplate(waDeps, { templateId })))).toBe(
      'CONFLICT',
    );
    expect(
      await code(
        as('m5', org, () =>
          createTemplate(waDeps, {
            name: 'promo_bad',
            language: 'en',
            category: 'utility',
            header: { type: 'image', mediaRef: intent.assetId },
            body: 'Hi {{1}}',
            examples: ['A'],
          }),
        ),
      ),
    ).toBe('VALIDATION_FAILED'); // a PDF attachment, not a library image
    const img = await upload('m5', org, 'header.png', PNG);
    const t2 = await as('m5', org, () =>
      createTemplate(waDeps, {
        name: 'promo_image',
        language: 'en',
        category: 'utility',
        header: { type: 'image', mediaRef: img.id },
        body: 'Hi {{1}}, here is your update.',
        examples: ['Asha'],
      }),
    );
    await as('m5', org, () => submitTemplate(waDeps, { templateId: t2.templateId }));
    await drain();
    expect(await code(as('m5', org, () => deleteMedia(media, img.id)))).toBe('CONFLICT'); // used by a template
    expect((await as('m5', org, () => mediaStatus(media, img.id))).usage).toBe(1);
    await as('m5', org, () =>
      recordOptIn(contacts, {
        contactId: v.contact!.id,
        data: { scopes: ['utility'], source: 'manual', evidenceNote: 'Form' },
      }),
    );
    await as('m5', org, () =>
      sendTemplate(deps, {
        contactId: v.contact!.id,
        templateId: t2.templateId,
        params: ['Asha'],
        clientRequestKey: key(),
      }),
    );
    await drain();
    const doc = (await assetDoc(org, img.id))!;
    expect(doc.providerMedia).toHaveLength(1);
    expect(doc.providerMedia[0]!.mediaId).toMatch(/^mockmedia\./);
    const sent = await as('m5', org, () => getConversation(deps, conv.id));
    expect(sent.messages.filter((m) => m.type === 'template').at(-1)!.status).toBe('delivered');
    // Removing the template frees the file.
    await as('m5', org, () => deleteTemplate(waDeps, { templateId: t2.templateId }));
    await drain();
    await as('m5', org, () => deleteMedia(media, img.id));
  });

  it('5h review regressions: no overwrite after the scan, integrity re-check, marketers see the library only, header media failures pause campaigns', async () => {
    const { org, ids } = await readyOrg('m6');
    await addMember(org, 'm6', 'mk6', 'marketer');
    // 5h-S01: the signed fields cannot replace a scanned file.
    const img = await upload('m6', org, 'header.png', PNG);
    expect(
      await storage.acceptUpload(img.intent.fields, Buffer.concat([PNG, Buffer.from('x')])),
    ).toEqual({ ok: false, reason: 'exists' });
    // 5h-S08: fields must be exactly the signed set.
    const partial = { ...img.intent.fields };
    delete (partial as Record<string, string | undefined>).allowed_formats;
    expect((await storage.acceptUpload(partial, PNG)).ok).toBe(false);
    // 5h-S03: marketers cannot read conversation files.
    await inbound(ids, '919876543290', 'photo');
    const p = metaInboundMediaPayload({
      wabaId: ids.wabaId,
      phoneNumberId: ids.phoneNumberId,
      from: '919876543290',
      id: 'wamid.R6',
      mediaId: 'media.p6',
      kind: 'image',
      at: clock,
    });
    const b = Buffer.from(JSON.stringify(p));
    await ingestMetaWebhook(waDeps, b, signMetaBody(b, APP_SECRET));
    await drain();
    const inboundAsset = (await sys(org, () =>
      media.media.MediaAsset.findOne({ organizationId: org, category: 'inbound' }).lean(),
    ))!;
    expect(await code(as('mk6', org, () => listMedia(media, { category: 'inbound' })))).toBe(
      'FORBIDDEN',
    );
    expect(
      await code(as('mk6', org, () => readMediaContent(media, inboundAsset._id.toString()))),
    ).toBe('NOT_FOUND');
    expect(
      (await as('mk6', org, () => listMedia(media, {}))).assets.every(
        (a) => a.category === 'library',
      ),
    ).toBe(true);
    // 5h-B01 + 5h-S01: the stored file changes after its scan → a campaign using it as header
    // media pauses (funds stay reserved, nothing stuck), and the file is re-scanned.
    const t = await as('m6', org, () =>
      createTemplate(waDeps, {
        name: 'promo_hdr6',
        language: 'en',
        category: 'utility',
        header: { type: 'image', mediaRef: img.id },
        body: 'Hi {{1}}',
        examples: ['A'],
      }),
    );
    await as('m6', org, () => submitTemplate(waDeps, { templateId: t.templateId }));
    await drain();
    for (const phone of ['+919876543291', '+919876543292']) {
      const { contactId } = await as('m6', org, () =>
        createContact(contacts, { phone, name: 'C', tags: ['vip'] }),
      );
      await as('m6', org, () =>
        recordOptIn(contacts, {
          contactId,
          data: { scopes: ['utility'], source: 'manual', evidenceNote: 'Form' },
        }),
      );
    }
    const number = await sys(org, () => wa.WhatsAppNumber.findOne({ organizationId: org }).lean());
    const { id: campaignId } = await as('m6', org, () =>
      createCampaign(deps.c, {
        name: 'Header promo',
        numberId: number!._id.toString(),
        templateId: t.templateId,
        audience: { tags: ['vip'] },
        variableMapping: [{ source: 'name', fallback: 'there' }],
      }),
    );
    const doc = (await assetDoc(org, img.id))!;
    const stored = (await memStore.get(doc.publicId))!;
    await memStore.put({ ...stored, data: Buffer.concat([PNG, Buffer.from('tampered')]) });
    expect(await code(as('m6', org, () => readMediaContent(media, img.id)))).toBe('CONFLICT');
    await drain(); // re-scan of the changed file
    expect((await assetDoc(org, img.id))!.status).toBe('available');
    await memStore.put({ ...stored, data: Buffer.concat([PNG, Buffer.from('again')]) });
    await as('m6', org, () => launchCampaign(deps.c, campaignId, { mode: 'now' }));
    await drain();
    const v = await as('m6', org, () => getCampaign(deps.c, campaignId));
    expect(v.status).toBe('paused');
    expect(v.report.states).toMatchObject({ queued: 2, delivered: 0 }); // waiting, not stuck
    const dispatching = await sys(org, () =>
      deps.c.campaigns.CampaignRecipient.countDocuments({
        organizationId: org,
        state: 'dispatching',
      }),
    );
    expect(dispatching).toBe(0);
    expect(BigInt(v.report.money!.reservedPaise)).toBeGreaterThan(0n);
    expect((await wallet(org)).reserved).toBeGreaterThan(0n);
  });
});

/**
 * 6e: the real media service against the real Cloudinary free account. Only through
 * `pnpm test:cloudinary:app` (SPECTRA_CLOUDINARY_LIVE=1). Synthetic files only; every object created
 * is deleted at the end. MongoDB is the in-memory test database.
 */
const live = process.env.SPECTRA_CLOUDINARY_LIVE === '1';
if (live) loadCheckEnv('dev');
describe.skipIf(!live)('media pipeline against real Cloudinary (6e, synthetic files)', () => {
  let cloud: CloudinaryStorage;
  let liveMedia: MediaDeps;
  beforeAll(() => {
    cloud = new CloudinaryStorage(parseCloudinaryUrl(process.env.CLOUDINARY_URL ?? ''));
    liveMedia = { ...media, storage: cloud, env: 'spectra-dev-test' };
  });
  beforeEach(() => {
    activeMedia = liveMedia;
  });
  afterAll(async () => {
    activeMedia = undefined;
    const assets = await media.media.MediaAsset.collection.find({}).toArray();
    for (const a of assets) {
      await cloud
        .delete(a.publicId as string, a.resourceType as 'image' | 'video' | 'raw')
        .catch(() => undefined);
    }
  });

  async function post(fields: Record<string, string>, url: string, data: Buffer, ext: string) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    form.set('file', new Blob([new Uint8Array(data)]), `f.${ext}`);
    return (await fetch(url, { method: 'POST', body: form })).status;
  }
  async function liveUpload(
    user: string,
    org: Types.ObjectId,
    name: string,
    data: Buffer,
    category: 'library' | 'attachment' = 'library',
  ) {
    const intent = await as(user, org, () =>
      createUploadIntent(liveMedia, { category, filename: name, bytes: data.length }),
    );
    const status = await post(intent.fields, intent.uploadUrl, data, name.split('.').pop()!);
    const confirmed =
      status === 200 ? await as(user, org, () => confirmUpload(liveMedia, intent.assetId)) : null;
    await drain();
    return { id: intent.assetId, status, confirmed };
  }

  it('image, PDF and audio go signed upload → quarantine → scan → available, served authenticated', async () => {
    const { org } = await readyOrg('lv1');
    // Generated with FFmpeg (test pattern and sine tone), never real content.
    const files: [string, Buffer, 'library' | 'attachment'][] = [
      ['banner.png', PNG, 'library'],
      ['terms.pdf', PDF, 'library'],
      ['clip.mp4', syntheticClip('mp4'), 'library'],
      ['clip.3gp', syntheticClip('3gp'), 'library'],
    ];
    for (const [name, data, category] of files) {
      const r = await liveUpload('lv1', org, name, data, category);
      expect(r.status, name).toBe(200);
      const d = (await assetDoc(org, r.id))!;
      expect(d.status, `${name}: ${d.rejectReason ?? ''}`).toBe('available');
      expect(d.publicId.startsWith(`spectra-dev-test/${org.toString()}/${category}/`)).toBe(true);
      const c = await as('lv1', org, () => readMediaContent(liveMedia, r.id));
      expect(c.data.length).toBeGreaterThan(0);
      expect(
        (await cloud.getAsset(d.publicId, d.resourceType))?.deliveryType,
        `${name} delivery`,
      ).toBe('authenticated');
    }
  });

  it('malware (simulated scanner) is rejected and removed from Cloudinary; format lies are refused', async () => {
    const { org } = await readyOrg('lv2');
    const wrong = await liveUpload('lv2', org, 'photo.png', PDF);
    expect(wrong.status).toBeGreaterThanOrEqual(400);
    const bad = await liveUpload(
      'lv2',
      org,
      'invoice.pdf',
      Buffer.concat([PDF, Buffer.from(EICAR)]),
    );
    const d = (await assetDoc(org, bad.id))!;
    expect(d).toMatchObject({
      status: 'rejected',
      rejectReason: 'Malware detected',
      storageDeleted: true,
    });
    expect(await cloud.getAsset(d.publicId, d.resourceType)).toBeNull();
  });

  it('another organization cannot read or delete it; delete removes the Cloudinary object; quota holds', async () => {
    const { org } = await readyOrg('lv3');
    const other = await readyOrg('lv3x');
    const r = await liveUpload('lv3', org, 'mine.png', PNG);
    const d = (await assetDoc(org, r.id))!;
    expect(d.status).toBe('available');
    expect(await code(as('lv3x', other.org, () => readMediaContent(liveMedia, r.id)))).toBe(
      'NOT_FOUND',
    );
    expect(await code(as('lv3x', other.org, () => deleteMedia(liveMedia, r.id)))).toBe('NOT_FOUND');
    expect(
      await code(
        as('lv3', org, () =>
          createUploadIntent(liveMedia, {
            category: 'library',
            filename: 'a.pdf',
            bytes: 70 * 1024,
          }),
        ),
      ),
    ).toBe('CONFLICT'); // quota 64 KB
    await as('lv3', org, () => deleteMedia(liveMedia, r.id));
    await drain();
    expect(await assetDoc(org, r.id)).toMatchObject({ status: 'deleted', storageDeleted: true });
    expect(await cloud.getAsset(d.publicId, d.resourceType)).toBeNull();
  });

  it('an upload never confirmed expires and its Cloudinary object is removed', async () => {
    const { org } = await readyOrg('lv4');
    const intent = await as('lv4', org, () =>
      createUploadIntent(liveMedia, {
        category: 'library',
        filename: 'late.png',
        bytes: PNG.length,
      }),
    );
    expect(await post(intent.fields, intent.uploadUrl, PNG, 'png')).toBe(200);
    clock = new Date(clock.getTime() + 61 * 60_000);
    expect(await code(as('lv4', org, () => confirmUpload(liveMedia, intent.assetId)))).toBe(
      'CONFLICT',
    );
    await drain();
    const d = (await assetDoc(org, intent.assetId))!;
    expect(d).toMatchObject({ status: 'expired', storageDeleted: true });
    expect(await cloud.getAsset(d.publicId, d.resourceType)).toBeNull();
  });

  it('audio (OGG, M4A, MP3) is accepted; formats Cloudinary accepts but WhatsApp does not are refused', async () => {
    const { org } = await readyOrg('lv5');
    for (const kind of ['ogg', 'm4a', 'mp3'] as const) {
      const r = await liveUpload('lv5', org, `tone.${kind}`, syntheticClip(kind), 'attachment');
      const d = (await assetDoc(org, r.id))!;
      expect(d.status, `${kind}: ${d.rejectReason ?? ''}`).toBe('available');
      expect(d.resourceType).toBe('video'); // Cloudinary stores audio as the video resource type
    }
    // Cloudinary itself stores WebM and WAV (adapter level); the application refuses them
    // because WhatsApp cannot send them: the two format lists are independent.
    for (const [kind, name] of [
      ['webm', 'clip.webm'],
      ['wav', 'tone.wav'],
    ] as const) {
      const pid = `spectra-dev-test/format-check/${kind}-${Date.now()}`;
      const put = await cloud.put({
        publicId: pid,
        resourceType: 'video',
        format: kind,
        data: syntheticClip(kind),
      });
      expect(put.deliveryType).toBe('authenticated');
      await cloud.delete(pid, 'video');
      for (const category of ['library', 'attachment'] as const) {
        expect(
          await code(
            as('lv5', org, () =>
              createUploadIntent(liveMedia, { category, filename: name, bytes: 1000 }),
            ),
          ),
        ).toBe('VALIDATION_FAILED');
      }
    }
  });

  it('video: tenant isolation, size rules, quota and deletion against real Cloudinary', async () => {
    const { org } = await readyOrg('lv6');
    const other = await readyOrg('lv6x');
    const mp4 = syntheticClip('mp4');
    const r = await liveUpload('lv6', org, 'promo.mp4', mp4);
    const d = (await assetDoc(org, r.id))!;
    expect(d.status).toBe('available');
    expect((await cloud.getAsset(d.publicId, 'video'))?.deliveryType).toBe('authenticated');
    expect(await code(as('lv6x', other.org, () => readMediaContent(liveMedia, r.id)))).toBe(
      'NOT_FOUND',
    );
    expect(await code(as('lv6x', other.org, () => deleteMedia(liveMedia, r.id)))).toBe('NOT_FOUND');
    // A declared size over the video limit is refused before anything is signed.
    expect(
      await code(
        as('lv6', org, () =>
          createUploadIntent(liveMedia, {
            category: 'library',
            filename: 'big.mp4',
            bytes: 17 * 1024 * 1024,
          }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
    // Quota (64 KB): a second and third clip fill it; the next is refused.
    const second = await liveUpload('lv6', org, 'second.mp4', mp4);
    expect((await assetDoc(org, second.id))!.status).toBe('available');
    const third = await liveUpload('lv6', org, 'third.mp4', mp4);
    expect((await assetDoc(org, third.id))!.status).toBe('available');
    expect(
      await code(
        as('lv6', org, () =>
          createUploadIntent(liveMedia, {
            category: 'library',
            filename: 'fourth.mp4',
            bytes: mp4.length * 2,
          }),
        ),
      ),
    ).toBe('CONFLICT');
    await as('lv6', org, () => deleteMedia(liveMedia, r.id));
    await drain();
    expect(await assetDoc(org, r.id)).toMatchObject({ status: 'deleted', storageDeleted: true });
    expect(await cloud.getAsset(d.publicId, 'video')).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import {
  classifyProviderError,
  createWhatsAppProvider,
  metaInboundTextPayload,
  metaTemplateCategoryPayload,
  MockWhatsAppProvider,
  mockProvisionNumber,
  mockTemplateId,
  mockTemplateReviewPayload,
  parseMetaWebhook,
  payloadDedupKey,
  signMetaBody,
  verifyMetaChallenge,
  verifyMetaSignature,
  WebhookParseError,
} from './index';

const secret = 'test-app-secret-not-real';
const buf = (o: unknown) => Buffer.from(JSON.stringify(o));
const acc = { provider: 'mock' as const, wabaId: '900000000000001' };

describe('Meta webhook signature (WA-006, SEC-011)', () => {
  it('accepts the exact raw body and rejects any change, wrong secret or malformed header', () => {
    const body = buf({ object: 'whatsapp_business_account', entry: [] });
    const sig = signMetaBody(body, secret);
    expect(verifyMetaSignature(body, sig, secret)).toBe(true);
    expect(verifyMetaSignature(Buffer.concat([body, Buffer.from(' ')]), sig, secret)).toBe(false);
    expect(verifyMetaSignature(body, sig, 'other-secret')).toBe(false);
    expect(verifyMetaSignature(body, sig.replace('sha256=', 'sha1='), secret)).toBe(false);
    expect(verifyMetaSignature(body, 'sha256=abc', secret)).toBe(false);
    expect(verifyMetaSignature(body, undefined, secret)).toBe(false);
    expect(verifyMetaSignature(body, sig, '')).toBe(false);
  });

  it('GET handshake echoes only a plain challenge for the right token', () => {
    const p = (o: Record<string, string>) => new URLSearchParams(o);
    expect(
      verifyMetaChallenge(
        p({ 'hub.mode': 'subscribe', 'hub.verify_token': 'tok', 'hub.challenge': '12345' }),
        'tok',
      ),
    ).toBe('12345');
    expect(
      verifyMetaChallenge(
        p({ 'hub.mode': 'subscribe', 'hub.verify_token': 'bad', 'hub.challenge': '1' }),
        'tok',
      ),
    ).toBeNull();
    expect(
      verifyMetaChallenge(
        p({ 'hub.mode': 'subscribe', 'hub.verify_token': 'tok', 'hub.challenge': '<script>' }),
        'tok',
      ),
    ).toBeNull();
    expect(
      verifyMetaChallenge(
        p({ 'hub.mode': 'unsubscribe', 'hub.verify_token': 'tok', 'hub.challenge': '1' }),
        'tok',
      ),
    ).toBeNull();
    expect(
      verifyMetaChallenge(
        p({ 'hub.mode': 'subscribe', 'hub.verify_token': '', 'hub.challenge': '1' }),
        '',
      ),
    ).toBeNull();
  });
});

describe('Meta webhook parsing (WA-007 dedup keys)', () => {
  it('normalises inbound, status, template and category changes with stable dedup keys', () => {
    const at = new Date('2026-12-03T10:00:00Z');
    const inbound = parseMetaWebhook(
      buf(
        metaInboundTextPayload({
          wabaId: 'W1',
          phoneNumberId: 'P1',
          from: '919876543210',
          id: 'wamid.A',
          text: 'STOP',
          at,
        }),
      ),
    );
    expect(inbound).toEqual([
      expect.objectContaining({
        kind: 'inbound_message',
        dedupKey: 'meta:in:wamid.A',
        phoneNumberId: 'P1',
        from: '919876543210',
        text: 'STOP',
        timestamp: at,
      }),
    ]);

    const review = parseMetaWebhook(
      buf(
        mockTemplateReviewPayload({
          wabaId: 'W1',
          providerTemplateId: '42',
          name: 'order_update',
          language: 'en',
        }),
      ),
    );
    expect(review).toEqual([
      expect.objectContaining({
        kind: 'template_status',
        providerTemplateId: '42',
        status: 'approved',
      }),
    ]);
    const rejected = parseMetaWebhook(
      buf(
        mockTemplateReviewPayload({
          wabaId: 'W1',
          providerTemplateId: '43',
          name: 'promo_reject',
          language: 'en',
        }),
      ),
    );
    expect(rejected[0]).toMatchObject({ status: 'rejected', reason: 'INVALID_FORMAT' });

    const cat = parseMetaWebhook(
      buf(
        metaTemplateCategoryPayload({
          wabaId: 'W1',
          providerTemplateId: '42',
          previous: 'utility',
          next: 'marketing',
        }),
      ),
    );
    expect(cat[0]).toMatchObject({
      kind: 'template_category',
      previousCategory: 'utility',
      newCategory: 'marketing',
    });

    const status = parseMetaWebhook(
      buf({
        object: 'whatsapp_business_account',
        entry: [
          {
            id: 'W1',
            changes: [
              {
                field: 'messages',
                value: {
                  metadata: { phone_number_id: 'P1' },
                  statuses: [
                    {
                      id: 'wamid.B',
                      status: 'delivered',
                      timestamp: '1764756000',
                      biz_opaque_callback_data: 'msg-1',
                      pricing: { billable: true, category: 'utility' },
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    );
    expect(status[0]).toMatchObject({
      kind: 'message_status',
      dedupKey: 'meta:st:wamid.B:delivered:1764756000',
      callbackData: 'msg-1',
      billable: true,
    });

    // The same change re-delivered in another batch keeps its key; the payload key differs.
    const twice = parseMetaWebhook(
      buf(
        mockTemplateReviewPayload({
          wabaId: 'W1',
          providerTemplateId: '42',
          name: 'order_update',
          language: 'en',
        }),
      ),
    );
    expect(twice[0]!.dedupKey).toBe(review[0]!.dedupKey);
    expect(payloadDedupKey(Buffer.from('a'))).not.toBe(payloadDedupKey(Buffer.from('b')));
  });

  it('keeps unrecognised changes as unknown events and rejects non-WABA bodies', () => {
    const ev = parseMetaWebhook(
      buf({
        object: 'whatsapp_business_account',
        entry: [{ id: 'W1', changes: [{ field: 'security', value: { x: 1 } }] }],
      }),
    );
    expect(ev).toEqual([expect.objectContaining({ kind: 'unknown', field: 'security' })]);
    expect(() => parseMetaWebhook(Buffer.from('not json'))).toThrow(WebhookParseError);
    expect(() => parseMetaWebhook(buf({ object: 'page', entry: [] }))).toThrow(WebhookParseError);
  });
});

describe('error taxonomy (WA-012)', () => {
  it('maps codes and transport failures to classes', () => {
    expect(classifyProviderError({ code: 130429 })).toBe('retryable');
    expect(classifyProviderError({ code: '131026' })).toBe('non_retryable');
    expect(classifyProviderError({ code: '131047' })).toBe('policy');
    expect(classifyProviderError({ code: '190' })).toBe('auth');
    expect(classifyProviderError({ timedOut: true, code: '131026' })).toBe('ambiguous');
    expect(classifyProviderError({ httpStatus: 503 })).toBe('retryable');
    expect(classifyProviderError({ httpStatus: 401 })).toBe('auth');
    expect(classifyProviderError({ httpStatus: 400, code: '999999' })).toBe('non_retryable');
  });
});

describe('mock provider (WA-002)', () => {
  it('is deterministic across instances and covers the send scenarios', async () => {
    const a = new MockWhatsAppProvider('seed');
    const b = new MockWhatsAppProvider('seed');
    const tpl = { name: 'order_update', language: 'en' };
    const r1 = await a.sendTemplate(acc, '+919876543210', tpl, ['Asha'], 'm1');
    expect(r1).toEqual(await b.sendTemplate(acc, '+919876543210', tpl, ['Asha'], 'm1'));
    expect(r1.kind).toBe('accepted');
    expect(await a.sendText(acc, '+919876540429', 'x')).toMatchObject({
      kind: 'not_accepted',
      retryable: true,
      code: '130429',
    });
    expect(await a.sendText(acc, '+919876540026', 'x')).toMatchObject({
      kind: 'not_accepted',
      retryable: false,
    });
    expect(await a.sendText(acc, '+919876540408', 'x')).toMatchObject({ kind: 'ambiguous' });
  });

  it('templates, health and provisioning are stable and synthetic', async () => {
    const m = new MockWhatsAppProvider();
    const sub = await m.submitTemplate(acc, {
      name: 'x',
      language: 'en',
      category: 'utility',
      body: 'Hi',
    });
    expect(sub).toEqual({
      providerTemplateId: mockTemplateId(acc.wabaId, 'x', 'en'),
      status: 'pending',
    });
    expect((await m.listTemplates(acc)).map((t) => t.name)).toEqual([
      'order_update',
      'welcome_offer',
    ]);
    expect(await m.getNumberHealth(acc)).toMatchObject({
      status: 'CONNECTED',
      qualityRating: 'GREEN',
    });
    const p = mockProvisionNumber('org-1');
    expect(p).toEqual(mockProvisionNumber('org-1'));
    expect(p.displayPhone).toMatch(/^\+1 555 01\d\d$/);
    expect(p.wabaId).not.toBe(mockProvisionNumber('org-2').wabaId);
  });

  it('the live adapter cannot be created without its options', () => {
    expect(() => createWhatsAppProvider('meta-cloud')).toThrow(/needs its options/);
  });
});

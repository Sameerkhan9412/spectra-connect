import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  classifyProviderError,
  createWhatsAppProvider,
  MetaCloudProvider,
  MetaRequestError,
  parseMetaWebhook,
  ProviderMediaGoneError,
  type MetaCloudOptions,
  type ProviderAccountRef,
} from './index';

/**
 * 6b contract tests for the official Cloud API adapter. Every request and response here is a
 * MOCK built from Meta's documentation (retrieved 04-12-2026); nothing is sent to Meta. These
 * tests verify our side of the contract, not Meta's live behaviour (that is Phase 6g).
 */

const TOKEN = 'EAAtest-token-not-real-0123456789';
const acc: ProviderAccountRef = {
  provider: 'meta-cloud',
  wabaId: '102290129340398',
  phoneNumberId: '106540352242922',
  accessToken: TOKEN,
};
const TO = '+919876543210';

interface Call {
  url: URL;
  method: string;
  headers: Record<string, string>;
  json?: Record<string, unknown>;
  form?: FormData;
}
type Reply = Response | Error | 'hang';

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}
const accepted = (id = 'wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgS') =>
  json(200, {
    messaging_product: 'whatsapp',
    contacts: [{ input: '919876543210', wa_id: '919876543210' }],
    messages: [{ id, message_status: 'accepted' }],
  });
const metaError = (status: number, code: number, extra: Record<string, unknown> = {}) =>
  json(status, {
    error: {
      message: '(#' + code + ') test',
      type: 'OAuthException',
      code,
      fbtrace_id: 'AbCdEf123',
      ...extra,
    },
  });

function harness(replies: Reply[], opts: Partial<MetaCloudOptions> = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const logs: unknown[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>),
    );
    const call: Call = { url, method: init?.method ?? 'GET', headers };
    if (typeof init?.body === 'string')
      call.json = JSON.parse(init.body) as Record<string, unknown>;
    if (init?.body instanceof FormData) call.form = init.body;
    calls.push(call);
    const r = replies.shift();
    if (!r) throw new Error('unexpected request');
    if (r === 'hang') {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      });
    }
    if (r instanceof Error) throw r;
    return r;
  }) as typeof fetch;
  const p = new MetaCloudProvider({
    fetch: fetchFn,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    random: () => 0.5,
    recipientAllowlist: [TO],
    log: (level, msg, fields) => logs.push({ level, msg, fields }),
    ...opts,
  });
  return { p, calls, sleeps, logs };
}

describe('meta-cloud adapter: sends (mocked HTTP)', () => {
  it('text: endpoint, version, bearer token, body shape and callback data', async () => {
    const { p, calls } = harness([accepted()]);
    const r = await p.sendText(acc, TO, 'Hello', 'msg-1');
    expect(r).toEqual({
      kind: 'accepted',
      providerMessageId: 'wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgS',
    });
    expect(calls).toHaveLength(1);
    const c = calls[0]!;
    expect(c.method).toBe('POST');
    expect(c.url.toString()).toBe('https://graph.facebook.com/v23.0/106540352242922/messages');
    expect(c.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(c.headers['Content-Type']).toBe('application/json');
    expect(c.json).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '919876543210',
      type: 'text',
      text: { body: 'Hello', preview_url: false },
      biz_opaque_callback_data: 'msg-1',
    });
  });

  it('uses the configured Graph API version and refuses invalid versions or base URLs', async () => {
    const { p, calls } = harness([accepted()], { graphApiVersion: 'v27.0' });
    await p.sendText(acc, TO, 'Hi');
    expect(calls[0]!.url.pathname).toBe('/v27.0/106540352242922/messages');
    expect(() => new MetaCloudProvider({ graphApiVersion: 'latest' })).toThrow(/version/);
    expect(() => new MetaCloudProvider({ baseUrl: 'http://graph.facebook.com' })).toThrow(/https/);
  });

  it('template: name, language code, header media and positional body parameters [VERIFY 6g]', async () => {
    const { p, calls } = harness([accepted()]);
    await p.sendTemplate(
      acc,
      TO,
      { name: 'order_update', language: 'en_US' },
      ['Asha', 'A-1001'],
      'msg-2',
      { type: 'image', mediaId: '1234567890' },
    );
    expect(calls[0]!.json).toMatchObject({
      type: 'template',
      template: {
        name: 'order_update',
        language: { code: 'en_US' },
        components: [
          { type: 'header', parameters: [{ type: 'image', image: { id: '1234567890' } }] },
          {
            type: 'body',
            parameters: [
              { type: 'text', text: 'Asha' },
              { type: 'text', text: 'A-1001' },
            ],
          },
        ],
      },
      biz_opaque_callback_data: 'msg-2',
    });
  });

  it('media: document with caption and filename; invalid captions are refused locally', async () => {
    const { p, calls } = harness([accepted()]);
    await p.sendMedia(acc, TO, {
      kind: 'document',
      mediaId: '555',
      caption: 'Invoice',
      filename: 'invoice.pdf',
    });
    expect(calls[0]!.json).toMatchObject({
      type: 'document',
      document: { id: '555', caption: 'Invoice', filename: 'invoice.pdf' },
    });
    expect(
      await p.sendMedia(acc, TO, {
        kind: 'audio',
        mediaId: '556',
        caption: 'no captions on audio',
      }),
    ).toMatchObject({ kind: 'not_accepted', code: 'INVALID_CAPTION', retryable: false });
    expect(
      await p.sendMedia(acc, TO, { kind: 'image', mediaId: '557', caption: 'x'.repeat(1025) }),
    ).toMatchObject({ kind: 'not_accepted', code: 'INVALID_CAPTION' });
    expect(calls).toHaveLength(1);
  });

  it('interactive reply buttons and lists match the documented shape and limits', async () => {
    const { p, calls } = harness([accepted(), accepted('wamid.B')]);
    await p.sendInteractive(acc, TO, {
      type: 'buttons',
      header: 'Order',
      body: 'Confirm your slot?',
      footer: 'Reply below',
      buttons: [
        { id: 'yes', title: 'Yes' },
        { id: 'no', title: 'No' },
      ],
    });
    expect(calls[0]!.json).toMatchObject({
      type: 'interactive',
      interactive: {
        type: 'button',
        header: { type: 'text', text: 'Order' },
        body: { text: 'Confirm your slot?' },
        footer: { text: 'Reply below' },
        action: {
          buttons: [
            { type: 'reply', reply: { id: 'yes', title: 'Yes' } },
            { type: 'reply', reply: { id: 'no', title: 'No' } },
          ],
        },
      },
    });
    await p.sendInteractive(acc, TO, {
      type: 'list',
      body: 'Pick a branch',
      button: 'Branches',
      sections: [{ rows: [{ id: 'b1', title: 'Andheri', description: 'Open 9–6' }] }],
    });
    expect(calls[1]!.json).toMatchObject({
      interactive: {
        type: 'list',
        action: {
          button: 'Branches',
          sections: [{ rows: [{ id: 'b1', title: 'Andheri', description: 'Open 9–6' }] }],
        },
      },
    });
    const bad = [
      {
        type: 'buttons' as const,
        body: 'x',
        buttons: [1, 2, 3, 4].map((i) => ({ id: `b${i}`, title: `B${i}` })),
      },
      {
        type: 'buttons' as const,
        body: 'x',
        buttons: [
          { id: 'a', title: 'Same' },
          { id: 'b', title: 'Same' },
        ],
      },
      { type: 'buttons' as const, body: 'x', buttons: [{ id: 'a', title: 'x'.repeat(21) }] },
      {
        type: 'list' as const,
        body: 'x',
        button: 'Open',
        sections: [{ rows: Array.from({ length: 11 }, (_, i) => ({ id: `r${i}`, title: 'R' })) }],
      },
      {
        type: 'list' as const,
        body: 'x',
        button: 'Open',
        sections: [{ rows: [{ id: 'a', title: 'A' }] }, { rows: [{ id: 'b', title: 'B' }] }],
      },
    ];
    for (const m of bad) {
      expect(await p.sendInteractive(acc, TO, m)).toMatchObject({
        kind: 'not_accepted',
        code: 'INVALID_INTERACTIVE',
      });
    }
    expect(calls).toHaveLength(2);
  });

  it('enforces the recipient allowlist and needs a token, without any request', async () => {
    const { p, calls, logs } = harness([]);
    expect(await p.sendText(acc, '+919800000001', 'Hi')).toEqual({
      kind: 'not_accepted',
      retryable: false,
      code: 'RECIPIENT_NOT_ALLOWLISTED',
      errorClass: 'policy',
    });
    expect(JSON.stringify(logs)).not.toContain('919800000001'); // masked
    expect(
      await p.sendText(
        { provider: 'meta-cloud', wabaId: acc.wabaId, phoneNumberId: acc.phoneNumberId! },
        TO,
        'Hi',
      ),
    ).toMatchObject({
      code: 'NO_ACCESS_TOKEN',
      errorClass: 'auth',
    });
    expect(await p.sendText(acc, 'not-a-number', 'Hi')).toMatchObject({
      code: 'INVALID_RECIPIENT',
    });
    // 6b-S07: a leading + is required (no national formats).
    expect(await p.sendText(acc, '919876543210', 'Hi')).toMatchObject({
      code: 'INVALID_RECIPIENT',
    });
    // 6b-S06: accounts of another provider (e.g. mock-connected) never reach Meta.
    expect(await p.sendText({ ...acc, provider: 'mock' }, TO, 'Hi')).toMatchObject({
      code: 'INVALID_ACCOUNT',
    });
    await expect(p.getNumberHealth({ ...acc, provider: 'mock' })).rejects.toThrow(/Cloud API/);
    // 6b-S03: dot-only media IDs never reach a Graph URL.
    expect(await p.sendMedia(acc, TO, { kind: 'image', mediaId: '..' })).toMatchObject({
      code: 'INVALID_MEDIA',
    });
    await expect(p.downloadMedia(acc, '..', 1024)).rejects.toBeInstanceOf(ProviderMediaGoneError);
    const blocked = harness([], { recipientAllowlist: [] });
    expect(await blocked.p.sendText(acc, TO, 'Hi')).toMatchObject({
      code: 'RECIPIENT_NOT_ALLOWLISTED',
    });
    expect(calls).toHaveLength(0);
    expect(blocked.calls).toHaveLength(0);
  });

  it('retries throughput errors with bounded exponential backoff, then reports retryable', async () => {
    const ok = harness([metaError(400, 130429), metaError(400, 130429), accepted()]);
    expect(await ok.p.sendText(acc, TO, 'Hi', 'm-r1')).toMatchObject({ kind: 'accepted' });
    expect(ok.calls).toHaveLength(3);
    expect(ok.sleeps).toEqual([375, 750]); // base 500 → cap 500, 1000; jitter 0.5 → 75 %
    const out = harness([metaError(400, 130429), metaError(400, 130429), metaError(400, 130429)]);
    expect(await out.p.sendText(acc, TO, 'Hi', 'm-r2')).toEqual({
      kind: 'not_accepted',
      retryable: true,
      code: '130429',
      errorClass: 'retryable',
    });
    expect(out.calls).toHaveLength(3); // 1 + maxRetries (2)
    const big = harness(
      Array.from({ length: 6 }, () => metaError(400, 130429)),
      {
        maxRetries: 5,
        backoffMaxMs: 2000,
      },
    );
    await big.p.sendText(acc, TO, 'Hi');
    expect(Math.max(...big.sleeps)).toBeLessThanOrEqual(2000);
  });

  it('maps errors: permanent, policy and auth errors are not retried', async () => {
    for (const [code, cls] of [
      [131026, 'non_retryable'],
      [131047, 'policy'],
      [131049, 'policy'],
      [131050, 'policy'],
      [190, 'auth'],
      [132001, 'non_retryable'],
    ] as const) {
      const { p, calls } = harness([metaError(400, code)]);
      expect(await p.sendText(acc, TO, 'Hi')).toEqual({
        kind: 'not_accepted',
        retryable: false,
        code: String(code),
        errorClass: cls,
      });
      expect(calls).toHaveLength(1);
    }
    expect(classifyProviderError({ code: 250 })).toBe('auth');
    expect(classifyProviderError({ code: 131064 })).toBe('policy');
    expect(classifyProviderError({ code: 4 })).toBe('retryable');
    expect(classifyProviderError({ code: 999999, httpStatus: 400 })).toBe('non_retryable');
  });

  it('a timeout, a dropped connection, a gateway page or an unreadable success is ambiguous and never retried', async () => {
    const t = harness(['hang'], { timeoutMs: 1000 });
    expect(await t.p.sendText(acc, TO, 'Hi', 'm-t')).toEqual({
      kind: 'ambiguous',
      reason: 'timeout',
    });
    expect(t.calls).toHaveLength(1);
    const n = harness([new TypeError('fetch failed')]);
    expect(await n.p.sendText(acc, TO, 'Hi')).toMatchObject({ kind: 'ambiguous' });
    const g = harness([new Response('<html>Bad gateway</html>', { status: 502 })]);
    expect(await g.p.sendText(acc, TO, 'Hi')).toMatchObject({ kind: 'ambiguous' });
    expect(g.calls).toHaveLength(1);
    const u = harness([json(200, { messaging_product: 'whatsapp' })]);
    expect(await u.p.sendText(acc, TO, 'Hi')).toMatchObject({ kind: 'ambiguous' });
    // 6b-S01/B01: a 5xx (even with a Meta error body) or an "unknown / temporarily
    // unavailable" code may have been queued: ambiguous, never re-sent.
    for (const r of [
      metaError(500, 131000),
      metaError(503, 2),
      metaError(400, 1),
      metaError(400, 131016),
    ]) {
      const s = harness([r, accepted()]);
      expect(await s.p.sendText(acc, TO, 'Hi')).toMatchObject({ kind: 'ambiguous' });
      expect(s.calls).toHaveLength(1);
    }
    // A plain HTTP 429 refusal is throttling: retried.
    const t429 = harness([new Response('slow down', { status: 429 }), accepted()]);
    expect(await t429.p.sendText(acc, TO, 'Hi')).toMatchObject({ kind: 'accepted' });
    expect(t429.calls).toHaveLength(2);
  }, 10_000);

  it('the same callback data is sent once: concurrent and repeated calls share the result', async () => {
    const { p, calls } = harness([accepted('wamid.ONE'), 'hang', accepted('wamid.TWO')], {
      timeoutMs: 1000,
    });
    const [a, b] = await Promise.all([
      p.sendText(acc, TO, 'Hi', 'm-dup'),
      p.sendText(acc, TO, 'Hi', 'm-dup'),
    ]);
    expect(a).toEqual(b);
    expect(await p.sendText(acc, TO, 'Hi', 'm-dup')).toEqual(a);
    expect(calls).toHaveLength(1);
    // An ambiguous result is also remembered: no second request that could duplicate it.
    expect(await p.sendText(acc, TO, 'Hi', 'm-amb')).toMatchObject({ kind: 'ambiguous' });
    expect(await p.sendText(acc, TO, 'Hi', 'm-amb')).toMatchObject({ kind: 'ambiguous' });
    expect(calls).toHaveLength(2);
    expect(await p.sendText(acc, TO, 'Hi', 'm-other')).toMatchObject({
      providerMessageId: 'wamid.TWO',
    });
  }, 10_000);

  it('never exposes the access token in URLs, logs or errors', async () => {
    const { p, calls, logs } = harness([
      metaError(400, 131026),
      metaError(401, 190),
      metaError(401, 190),
    ]);
    await p.sendText(acc, TO, 'Hi');
    let err: unknown;
    try {
      await p.listTemplates(acc);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MetaRequestError);
    expect((err as MetaRequestError).details).toMatchObject({ code: '190', errorClass: 'auth' });
    const seen = JSON.stringify({
      urls: calls.map((c) => c.url.toString()),
      logs,
      err: String(err),
      details: (err as MetaRequestError).details,
    });
    expect(seen).not.toContain(TOKEN);
    expect(seen).toContain('AbCdEf123'); // the trace ID is kept for support
  });
});

describe('meta-cloud adapter: media (mocked HTTP)', () => {
  it('uploads as multipart with the documented fields; refuses unsupported or oversized files', async () => {
    const { p, calls } = harness([json(200, { id: '1037543291543636' })]);
    const r = await p.uploadMedia(acc, {
      data: Buffer.from('%PDF-1.4'),
      mime: 'application/pdf',
      filename: 'a.pdf',
    });
    expect(r).toEqual({ mediaId: '1037543291543636' });
    const c = calls[0]!;
    expect(c.url.pathname).toBe('/v23.0/106540352242922/media');
    expect(c.form!.get('messaging_product')).toBe('whatsapp');
    expect(c.form!.get('type')).toBe('application/pdf');
    expect((c.form!.get('file') as File).name).toBe('a.pdf');
    await expect(
      p.uploadMedia(acc, { data: Buffer.from('x'), mime: 'image/gif', filename: 'a.gif' }),
    ).rejects.toThrow(/Unsupported/);
    await expect(
      p.uploadMedia(acc, {
        data: Buffer.alloc(5 * 1024 * 1024 + 1),
        mime: 'image/png',
        filename: 'big.png',
      }),
    ).rejects.toThrow(/size/);
    expect(calls).toHaveLength(1);
  });

  const file = Buffer.from('%PDF-1.4 synthetic');
  const sha = createHash('sha256').update(file).digest('hex');
  const info = (url = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1') =>
    json(200, {
      messaging_product: 'whatsapp',
      url,
      mime_type: 'application/pdf',
      sha256: sha,
      file_size: file.length,
      id: '777',
    });

  it('downloads via the media URL with the token, verifying host, size and checksum', async () => {
    const { p, calls } = harness([info(), new Response(file, { status: 200 })]);
    const r = await p.downloadMedia(acc, '777', 1024);
    expect(r).toEqual({ data: file, mime: 'application/pdf', providerChecksum: 'verified' });
    expect(calls[0]!.url.toString()).toBe(
      'https://graph.facebook.com/v23.0/777?phone_number_id=106540352242922',
    );
    expect(calls[1]!.url.hostname).toBe('lookaside.fbsbx.com');
    expect(calls[1]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('never sends the token to a host outside Meta, and handles expiry and limits', async () => {
    const evil = harness([info('https://attacker.example/steal')]);
    await expect(evil.p.downloadMedia(acc, '777', 1024)).rejects.toThrow(/allowed Meta host/);
    expect(evil.calls).toHaveLength(1);
    const lookalike = harness([info('https://fbsbx.com.attacker.example/x')]);
    await expect(lookalike.p.downloadMedia(acc, '777', 1024)).rejects.toThrow(/allowed/);
    // 6b-S02: only the documented host, not every subdomain.
    const sub = harness([info('https://other.fbsbx.com/x')]);
    await expect(sub.p.downloadMedia(acc, '777', 1024)).rejects.toThrow(/allowed/);
    expect(sub.calls).toHaveLength(1);
    // Expired URL (404): a fresh URL is fetched once.
    const refresh = harness([
      info(),
      new Response('gone', { status: 404 }),
      info(),
      new Response(file, { status: 200 }),
    ]);
    expect((await refresh.p.downloadMedia(acc, '777', 1024)).data).toEqual(file);
    expect(refresh.calls).toHaveLength(4);
    // Expired media ID.
    const gone = harness([metaError(400, 100, { error_subcode: 33 })]);
    await expect(gone.p.downloadMedia(acc, '777', 1024)).rejects.toBeInstanceOf(
      ProviderMediaGoneError,
    );
    // Declared and streamed sizes above the cap; checksum mismatch.
    await expect(harness([info()]).p.downloadMedia(acc, '777', 5)).rejects.toThrow(/too large/);
    const lying = harness([
      json(200, {
        url: 'https://lookaside.fbsbx.com/x',
        mime_type: 'application/pdf',
        file_size: 1,
      }),
      new Response(Buffer.alloc(4096), { status: 200 }),
    ]);
    await expect(lying.p.downloadMedia(acc, '777', 1024)).rejects.toThrow(/too large/);
    const tampered = harness([
      info(),
      new Response(Buffer.from('other bytes!!!!!!'), { status: 200 }),
    ]);
    await expect(tampered.p.downloadMedia(acc, '777', 1024)).rejects.toThrow(/checksum/);
  });

  it('D-070: a missing checksum is reported as absent, never as verified', async () => {
    const { p } = harness([
      json(200, {
        messaging_product: 'whatsapp',
        url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=2',
        mime_type: 'application/pdf',
        file_size: file.length,
        id: '778',
      }),
      new Response(file, { status: 200 }),
    ]);
    const r = await p.downloadMedia(acc, '778', 1024);
    expect(r.providerChecksum).toBe('absent');
    expect(r.data).toEqual(file);
  });
});

describe('meta-cloud adapter: templates and number health (mocked HTTP)', () => {
  it('submits a template with Meta components and maps the response', async () => {
    const { p, calls } = harness([
      json(200, { id: '1407680676729941', status: 'PENDING', category: 'UTILITY' }),
    ]);
    const r = await p.submitTemplate(acc, {
      name: 'order_update',
      language: 'en_US',
      category: 'utility',
      header: { type: 'text', text: 'Your order' },
      body: 'Hi {{1}}, order {{2}} is ready.',
      footer: 'Spectra',
      buttons: [{ type: 'quick_reply', text: 'Thanks' }],
      examples: ['Asha', 'A-1001'],
    });
    expect(r).toEqual({ providerTemplateId: '1407680676729941', status: 'pending' });
    expect(calls[0]!.url.pathname).toBe('/v23.0/102290129340398/message_templates');
    expect(calls[0]!.json).toEqual({
      name: 'order_update',
      language: 'en_US',
      category: 'UTILITY',
      components: [
        { type: 'HEADER', format: 'TEXT', text: 'Your order' },
        {
          type: 'BODY',
          text: 'Hi {{1}}, order {{2}} is ready.',
          example: { body_text: [['Asha', 'A-1001']] },
        },
        { type: 'FOOTER', text: 'Spectra' },
        { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Thanks' }] },
      ],
    });
    await expect(
      p.submitTemplate(acc, { name: 'x', language: 'en', category: 'utility', body: 'Hi {{1}}' }),
    ).rejects.toThrow(/example/);
  });

  it('lists templates across pages, maps statuses and skips unknown categories', async () => {
    const page1 = json(200, {
      data: [
        {
          id: '1',
          name: 'a',
          language: 'en',
          category: 'MARKETING',
          status: 'APPROVED',
          components: [{ type: 'BODY', text: 'Hello' }],
        },
        { id: '2', name: 'b', language: 'en', category: 'UNKNOWN_X', status: 'APPROVED' },
      ],
      paging: { cursors: { before: 'B', after: 'CUR1' }, next: 'https://graph.facebook.com/next' },
    });
    const page2 = json(200, {
      data: [
        {
          id: '3',
          name: 'c',
          language: 'hi',
          category: 'UTILITY',
          status: 'REJECTED',
          rejected_reason: 'INVALID_FORMAT',
        },
      ],
      paging: { cursors: { before: 'C', after: 'CUR2' } },
    });
    const { p, calls } = harness([page1, page2]);
    const list = await p.listTemplates(acc);
    expect(list).toEqual([
      {
        providerTemplateId: '1',
        name: 'a',
        language: 'en',
        category: 'marketing',
        status: 'approved',
        definition: { name: 'a', language: 'en', category: 'marketing', body: 'Hello' },
      },
      {
        providerTemplateId: '3',
        name: 'c',
        language: 'hi',
        category: 'utility',
        status: 'rejected',
        rejectionReason: 'INVALID_FORMAT',
      },
    ]);
    expect(calls[1]!.url.searchParams.get('after')).toBe('CUR1');
    expect(calls).toHaveLength(2);
  });

  it('deletes one template by hsm_id and name; reads number health fields', async () => {
    const { p, calls } = harness([
      json(200, { success: true }),
      json(200, {
        display_phone_number: '15555555555',
        verified_name: 'Support Number',
        quality_rating: 'GREEN',
        status: 'CONNECTED',
        name_status: 'APPROVED',
        id: '106540352242922',
      }),
    ]);
    await p.deleteTemplate(acc, { name: 'order_update', providerTemplateId: '1407680676729941' });
    expect(calls[0]!.method).toBe('DELETE');
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({
      hsm_id: '1407680676729941',
      name: 'order_update',
    });
    expect(await p.getNumberHealth(acc)).toEqual({
      displayPhone: '15555555555',
      verifiedName: 'Support Number',
      qualityRating: 'GREEN',
      status: 'CONNECTED',
      nameStatus: 'APPROVED',
    });
  });

  it('management GETs are retried on timeouts and throttling; creation is not retried on a timeout', async () => {
    const health = harness(
      [new TypeError('reset'), metaError(400, 80007), json(200, { status: 'CONNECTED' })],
      {},
    );
    expect((await health.p.getNumberHealth(acc)).status).toBe('CONNECTED');
    expect(health.calls).toHaveLength(3);
    const create = harness([new TypeError('reset')]);
    await expect(
      create.p.submitTemplate(acc, {
        name: 'x',
        language: 'en',
        category: 'utility',
        body: 'Hello',
      }),
    ).rejects.toMatchObject({ details: { errorClass: 'ambiguous' } });
    expect(create.calls).toHaveLength(1);
  });
});

describe('meta-cloud adapter: webhook reconciliation and factory', () => {
  it('status webhooks echo the callback data used at send time (reconciles ambiguous sends)', () => {
    const body = Buffer.from(
      JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [
          {
            id: acc.wabaId,
            changes: [
              {
                field: 'messages',
                value: {
                  messaging_product: 'whatsapp',
                  metadata: {
                    display_phone_number: '15555555555',
                    phone_number_id: acc.phoneNumberId,
                  },
                  statuses: [
                    {
                      id: 'wamid.X',
                      status: 'failed',
                      timestamp: '1764800000',
                      recipient_id: '919876543210',
                      biz_opaque_callback_data: 'm-amb',
                      errors: [{ code: 131049, title: 'test' }],
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    );
    expect(parseMetaWebhook(body)[0]).toMatchObject({
      kind: 'message_status',
      providerMessageId: 'wamid.X',
      callbackData: 'm-amb',
      errorCode: '131049',
    });
  });

  it('the factory builds the adapter only with explicit options', () => {
    expect(createWhatsAppProvider('meta-cloud', { meta: { recipientAllowlist: [TO] } }).name).toBe(
      'meta-cloud',
    );
  });
});

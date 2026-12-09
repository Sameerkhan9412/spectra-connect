import { describe, expect, it } from 'vitest';
import {
  createAllowlistSender,
  createMockSender,
  createResendSender,
  isPermanentResend,
  PermanentEmailError,
  ResendError,
  validateResendKey,
} from './index';

const KEY = 're_test_0123456789abcdefghijkl'; // synthetic, not a real key
const msg = {
  to: 'owner@example.test',
  subject: 'Your balance is low',
  text: 'Body\nhttp://localhost:3000/app/billing',
  kind: 'low_balance',
  idempotencyKey: 'notify:abc:def',
};

function fake(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as unknown as typeof fetch;
  return { f, calls };
}
const sender = (f: typeof fetch) =>
  createResendSender({ apiKey: KEY, from: 'Spectra <no-reply@updates.example.test>', fetch: f });
const errOf = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Error,
  );

describe('Resend adapter (mocked HTTP; no request reaches Resend)', () => {
  it('posts one message with the documented headers and body', async () => {
    const { f, calls } = fake(200, { id: 'msg-1' });
    expect(await sender(f).send(msg)).toEqual({ id: 'msg-1' });
    const c = calls[0]!;
    expect(c.url).toBe('https://api.resend.com/emails');
    expect(c.init.method).toBe('POST');
    const h = c.init.headers as Record<string, string>;
    expect(h.authorization).toBe(`Bearer ${KEY}`);
    expect(h['user-agent']).toMatch(/spectra-connect/);
    expect(h['idempotency-key']).toBe('notify:abc:def');
    const body = JSON.parse(c.init.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({
      from: 'Spectra <no-reply@updates.example.test>',
      to: ['owner@example.test'],
      subject: msg.subject,
      text: msg.text,
      tags: [{ name: 'kind', value: 'low_balance' }],
    });
  });

  it("keeps idempotency keys within Resend's 256-character limit", async () => {
    const { f, calls } = fake(200, { id: 'm' });
    await sender(f).send({ ...msg, idempotencyKey: 'x'.repeat(400) });
    const k = (calls[0]!.init.headers as Record<string, string>)['idempotency-key']!;
    expect(k.length).toBeLessThanOrEqual(256);
  });

  it('classifies failures: only an unchangeable answer is permanent', async () => {
    for (const [status, name, permanent] of [
      [400, 'validation_error', true],
      [422, 'missing_required_field', true],
      [409, 'invalid_idempotent_request', true],
      [429, 'rate_limit_exceeded', false],
      [429, 'daily_quota_exceeded', false],
      [409, 'concurrent_idempotent_requests', false],
      [401, 'validation_error', false], // wrong or rotated key: an operator problem, not the message's
      [403, 'validation_error', false], // unverified domain or test-domain limit: fix, then retry
      [500, 'application_error', false],
      [503, 'service_unavailable', false],
    ] as const) {
      const { f } = fake(status, { name, message: 'recipient@secret.test details' });
      const e = await errOf(sender(f).send(msg));
      expect(e, `${status} ${name}`).toBeTruthy();
      expect(e instanceof PermanentEmailError, `${status} ${name}`).toBe(permanent);
      expect(isPermanentResend(status, name)).toBe(permanent);
      // Never the provider's message (it can echo addresses) or the key.
      expect(e!.message).not.toContain('secret.test');
      expect(e!.message).not.toContain(KEY);
    }
  });

  it('treats a network failure or a missing id as retryable, with no secrets in the error', async () => {
    const down = (() =>
      Promise.reject(new Error(`connect failed for ${KEY}`))) as unknown as typeof fetch;
    const e1 = await errOf(sender(down).send(msg));
    expect(e1).toBeInstanceOf(ResendError);
    expect(e1!.message).not.toContain(KEY);
    const { f } = fake(200, {});
    const e2 = await errOf(sender(f).send(msg));
    expect(e2).toBeInstanceOf(ResendError);
    expect(e2).not.toBeInstanceOf(PermanentEmailError);
  });

  it('refuses malformed configuration and header injection before any request', async () => {
    const { f, calls } = fake(200, { id: 'm' });
    expect(() => createResendSender({ apiKey: 'nope', from: 'a@b.test', fetch: f })).toThrow(
      /does not look/,
    );
    expect(() => createResendSender({ apiKey: KEY, from: 'not an address', fetch: f })).toThrow(
      /EMAIL_FROM/,
    );
    expect(validateResendKey(KEY)).toBe(true);
    const e = await errOf(sender(f).send({ ...msg, subject: 'a\r\nBcc: x@y.test' }));
    expect(e).toBeInstanceOf(PermanentEmailError);
    expect(calls).toHaveLength(0);
  });

  it('sends only to approved recipients (owner approval gate)', async () => {
    const { f, calls } = fake(200, { id: 'm' });
    const s = createAllowlistSender(sender(f), ['Owner@Example.test']);
    await s.send(msg); // case-insensitive match
    const e = await errOf(s.send({ ...msg, to: 'stranger@example.test' }));
    expect(e).toBeInstanceOf(PermanentEmailError);
    expect(calls).toHaveLength(1);
    // An empty list approves nobody.
    expect(await errOf(createAllowlistSender(createMockSender(), []).send(msg))).toBeInstanceOf(
      PermanentEmailError,
    );
  });
});

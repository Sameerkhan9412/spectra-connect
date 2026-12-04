import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createMockSender,
  createSinkSender,
  formatPaise,
  NOTICE_KINDS,
  noticeText,
  PermanentEmailError,
  renderNoticeEmail,
} from './index';

const msg = {
  to: 'owner@example.test',
  subject: 'Hello',
  text: 'Body',
  kind: 'low_balance',
  idempotencyKey: 'k1',
};

describe('email senders (ADR-007)', () => {
  it('sink writes one JSON file per message', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sink-'));
    try {
      const s = createSinkSender(dir);
      const r = await s.send({ ...msg, url: 'http://localhost:3000/app' });
      const files = await readdir(dir);
      expect(files).toEqual([r.id]);
      const body = JSON.parse(await readFile(path.join(dir, r.id), 'utf8')) as typeof msg;
      expect(body.to).toBe(msg.to);
      expect(body.kind).toBe('low_balance');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects malformed recipients and header injection permanently', async () => {
    const s = createMockSender();
    await expect(s.send({ ...msg, to: 'not an address' })).rejects.toBeInstanceOf(
      PermanentEmailError,
    );
    await expect(s.send({ ...msg, subject: 'a\r\nBcc: x@y.z' })).rejects.toBeInstanceOf(
      PermanentEmailError,
    );
    expect(s.sent).toHaveLength(0);
  });

  it('mock injects transient and permanent failures and dedups retries', async () => {
    const s = createMockSender();
    s.failNext(1);
    await expect(s.send(msg)).rejects.toThrow('unavailable');
    await s.send(msg);
    await s.send(msg);
    expect(s.sent).toHaveLength(1);
    s.failNext(1, { permanent: true });
    await expect(s.send({ ...msg, idempotencyKey: 'k2' })).rejects.toBeInstanceOf(
      PermanentEmailError,
    );
  });
});

describe('notice catalogue (NOTIF-001/002)', () => {
  it('formats paise with Indian grouping', () => {
    expect(formatPaise('12345678')).toBe('₹1,23,456.78');
    expect(formatPaise('5')).toBe('₹0.05');
    expect(formatPaise('abc')).toBe('');
  });

  it('every kind has an app-relative link and no raw payload leaks for unknown kinds', () => {
    for (const k of NOTICE_KINDS) {
      const n = noticeText(k, {});
      expect(n.link.startsWith('/')).toBe(true);
      expect(n.link.startsWith('//')).toBe(false);
      expect(n.title.length).toBeGreaterThan(0);
    }
    expect(noticeText('unknown_kind', { text: '<script>' }).body).not.toContain('<script>');
  });

  it('never builds links from payload values', () => {
    const n = noticeText('campaign_completed', {
      campaignId: '//evil.example/x',
      name: 'Diwali\r\nBcc: x',
    });
    expect(n.link).toBe('/app/campaigns');
    expect(n.body).not.toMatch(/[\r\n]/);
    const ok = noticeText('campaign_completed', { campaignId: 'a'.repeat(24) });
    expect(ok.link).toBe(`/app/campaigns/${'a'.repeat(24)}`);
  });

  it('renders an email with the brand and an absolute link on our origin', () => {
    const e = renderNoticeEmail(noticeText('low_balance', { availablePaise: '10000' }), {
      brand: 'Spectra Connect',
      baseUrl: 'http://localhost:3000',
    });
    expect(e.subject).toBe('Wallet balance is low | Spectra Connect');
    expect(e.url).toBe('http://localhost:3000/app/billing');
    expect(e.text).toContain('₹100.00');
  });
});

import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './logger';
import { maskPhone, redact } from './redact';

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(chunk.toString('utf8'));
      cb();
    },
  });
  return { lines, stream };
}

describe('redaction (SEC-008)', () => {
  it('masks phone numbers keeping the last 3 digits', () => {
    expect(maskPhone('call +919876543210 now')).toBe('call +*********210 now');
    expect(maskPhone('order 12345')).toBe('order 12345');
  });

  it('replaces secrets, omits message bodies and strips URL queries', () => {
    const out = redact({
      password: 'hunter2hunter2',
      headers: { Authorization: 'Bearer abc', cookie: 'sid=1' },
      body: 'Hi Asha, your OTP is 123456',
      otp: '123456',
      mediaUrl: 'https://lookaside.example.com/media?token=XYZ&ext=1',
      nested: { deeper: { accessToken: 't' } },
      to: '+919876543210',
    });
    const json = JSON.stringify(out);
    for (const leaked of [
      'hunter2',
      'Bearer abc',
      'sid=1',
      'Hi Asha',
      '123456',
      'token=XYZ',
      '9876543',
    ]) {
      expect(json).not.toContain(leaked);
    }
    expect(json).toContain('https://lookaside.example.com/media?[REDACTED]');
  });

  it('applies redaction to real log output, including the message string', () => {
    const { lines, stream } = capture();
    const log = createLogger({ name: 'test', destination: stream });
    log.info(
      { password: 'p@ss', phone: '+919876543210', body: 'secret text' },
      'sent to +919812345678',
    );
    const record = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(record.password).toBe('[REDACTED]');
    expect(record.body).toBe('[OMITTED]');
    expect(record.phone).toBe('+*********210');
    expect(record.msg).toBe('sent to +*********678');
    expect(record.level).toBe('info');
  });

  it('redacts error messages', () => {
    const { lines, stream } = capture();
    const log = createLogger({ name: 'test', destination: stream });
    log.error({ err: new Error('failed for +919876543210') }, 'send failed');
    expect(lines[0]).not.toContain('9876543');
  });
});

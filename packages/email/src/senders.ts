import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PermanentEmailError, type EmailSender, type OutgoingEmail } from './types';

const ADDRESS = /^[^\s@<>()[\]\\,;:"]{1,64}@[^\s@<>()[\]\\,;:"]{1,253}$/;

function check(msg: OutgoingEmail) {
  if (!ADDRESS.test(msg.to)) throw new PermanentEmailError('invalid recipient address');
  if (/[\r\n]/.test(msg.subject)) throw new PermanentEmailError('invalid subject');
}

/**
 * Development/test sink (ADR-007): each message is a JSON file in a git-ignored folder instead of
 * being sent. Config forbids the sink outside development and test (5b R4).
 */
export function createSinkSender(dir: string): EmailSender {
  const folder = path.resolve(process.cwd(), dir);
  return {
    name: 'sink',
    async send(msg) {
      check(msg);
      await mkdir(folder, { recursive: true });
      const at = new Date();
      const name = `${at.getTime()}-${randomBytes(4).toString('hex')}.json`;
      await writeFile(
        path.join(folder, name),
        JSON.stringify({ ...msg, at: at.toISOString() }, null, 2),
        'utf8',
      );
      return { id: name };
    },
  };
}

/** In-memory sender for tests, with failure injection (FS-46). */
export function createMockSender() {
  const sent: OutgoingEmail[] = [];
  let failures = 0;
  let permanent = false;
  const sender: EmailSender & {
    sent: OutgoingEmail[];
    failNext(n: number, opts?: { permanent?: boolean }): void;
  } = {
    name: 'mock',
    sent,
    failNext(n, opts = {}) {
      failures = n;
      permanent = !!opts.permanent;
    },
    send(msg) {
      try {
        check(msg);
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error('invalid email'));
      }
      if (failures > 0) {
        failures -= 1;
        return Promise.reject(
          permanent ? new PermanentEmailError('rejected') : new Error('email provider unavailable'),
        );
      }
      // Providers with idempotency keys accept a retry once; the mock does the same.
      if (!sent.some((s) => s.idempotencyKey === msg.idempotencyKey)) sent.push(msg);
      return Promise.resolve({ id: `mock-${sent.length}` });
    },
  };
  return sender;
}

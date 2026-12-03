import 'server-only';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '@spectra/logger';

export interface SinkMessage {
  to: string;
  subject: string;
  url: string;
}

/**
 * Development/test email sink (NOTIF-001, ADR-007): messages are written as JSON files to a
 * git-ignored folder instead of being sent. Never used in production (config forbids it).
 * The log line omits the link (it contains a token) and masks the address (SEC-008).
 */
export function createEmailSink(dir: string, log: Logger) {
  const folder = path.resolve(process.cwd(), dir);
  return {
    async send(msg: SinkMessage): Promise<void> {
      await mkdir(folder, { recursive: true });
      const at = new Date();
      const file = path.join(
        folder,
        `${at.getTime()}-${Math.random().toString(36).slice(2, 8)}.json`,
      );
      await writeFile(file, JSON.stringify({ ...msg, at: at.toISOString() }, null, 2), 'utf8');
      log.info({ subject: msg.subject, sink: path.basename(file) }, 'email written to dev sink');
    },
  };
}

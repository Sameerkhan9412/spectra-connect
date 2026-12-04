import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Development/test email sink for worker-sent mail (NOTIF-001, ADR-007): JSON files in a
 * git-ignored folder, the same format as the web app's sink. Never used in production (config
 * forbids the sink there, and no provider adapter exists yet).
 */
export function createWorkerEmailSink(dir: string) {
  const folder = path.resolve(process.cwd(), dir);
  return {
    async send(msg: { to: string; subject: string; url: string; text?: string }): Promise<string> {
      await mkdir(folder, { recursive: true });
      const at = new Date();
      const name = `${at.getTime()}-${Math.random().toString(36).slice(2, 8)}.json`;
      await writeFile(
        path.join(folder, name),
        JSON.stringify({ ...msg, at: at.toISOString() }, null, 2),
        'utf8',
      );
      return name;
    },
  };
}

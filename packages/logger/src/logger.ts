import { pino, type DestinationStream, type Logger as PinoLogger } from 'pino';
import { redact } from './redact';

export type Logger = PinoLogger;

export interface LoggerOptions {
  name: string;
  level?: string;
  /** Static fields added to every record (e.g. app, env). Never put secrets here. */
  base?: Record<string, string>;
  /** Test hook: write to a custom destination instead of stdout. */
  destination?: DestinationStream;
}

/** Structured JSON logger with redaction applied to every record (SEC-008, NFR-018). */
export function createLogger(opts: LoggerOptions): Logger {
  const options: pino.LoggerOptions = {
    name: opts.name,
    level: opts.level ?? 'info',
    base: { ...(opts.base ?? {}) },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
      log: (record) => redact(record) as Record<string, unknown>,
    },
    hooks: {
      // Redact the message string too (it may embed phone numbers or URLs).
      logMethod(args, method) {
        const redacted = args.map((a) => (typeof a === 'string' ? (redact(a) as string) : a));
        method.apply(this, redacted as Parameters<typeof method>);
      },
    },
    serializers: {
      err: (err: unknown) => redact(err),
    },
  };
  return opts.destination ? pino(options, opts.destination) : pino(options);
}

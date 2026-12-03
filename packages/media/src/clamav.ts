import { connect } from 'node:net';
import type { ScanVerdict, Scanner } from './types';

/**
 * ClamAV (clamd) scanner over TCP using the INSTREAM command (ADR-008): `zINSTREAM\0`, then
 * chunks of `<uint32 BE length><bytes>`, terminated by a zero-length chunk. Any connection error,
 * timeout or unexpected reply is an `error` verdict (fail-closed, MEDIA-004).
 */
export class ClamAvScanner implements Scanner {
  readonly name = 'clamav' as const;

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly timeoutMs = 30_000,
    private readonly chunkSize = 64 * 1024,
    /** Must not exceed clamd's StreamMaxLength (default 25 MB; raise it to 100 MB for documents). */
    readonly maxBytes = 25 * 1024 * 1024,
  ) {}

  scan(data: Buffer): Promise<ScanVerdict> {
    return new Promise((resolve) => {
      let done = false;
      let reply = '';
      const finish = (v: ScanVerdict) => {
        if (done) return;
        done = true;
        socket.destroy();
        resolve(v);
      };
      const socket = connect({ host: this.host, port: this.port }, () => {
        socket.write('zINSTREAM\0');
        for (let i = 0; i < data.length; i += this.chunkSize) {
          const chunk = data.subarray(i, i + this.chunkSize);
          const len = Buffer.alloc(4);
          len.writeUInt32BE(chunk.length);
          socket.write(len);
          socket.write(chunk);
        }
        socket.write(Buffer.alloc(4));
      });
      socket.setTimeout(this.timeoutMs, () => finish({ verdict: 'error', reason: 'timeout' }));
      socket.on('error', () => finish({ verdict: 'error', reason: 'connection' }));
      socket.on('data', (d) => {
        reply += d.toString('utf8');
        if (!reply.includes('\0')) return;
        const line = reply.split('\0')[0]!.trim();
        if (/: OK$/.test(line)) finish({ verdict: 'clean' });
        else {
          const m = /: (.+) FOUND$/.exec(line);
          finish(
            m
              ? { verdict: 'infected', signature: m[1]!.slice(0, 120) }
              : { verdict: 'error', reason: 'unexpected reply' },
          );
        }
      });
      socket.on('end', () => finish({ verdict: 'error', reason: 'closed' }));
    });
  }
}

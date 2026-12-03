/**
 * Graceful shutdown coordinator (NFR-014): on SIGTERM/SIGINT, run registered closers in
 * reverse registration order, bounded by a timeout, then exit. Closers must be idempotent.
 */
export type Closer = { name: string; close: () => Promise<void> };

export interface ShutdownResult {
  closed: string[];
  failed: string[];
  timedOut: boolean;
}

export function createShutdown(timeoutMs = 30_000) {
  const closers: Closer[] = [];
  let running: Promise<ShutdownResult> | undefined;

  async function runAll(): Promise<ShutdownResult> {
    const result: ShutdownResult = { closed: [], failed: [], timedOut: false };
    const work = (async () => {
      for (const c of [...closers].reverse()) {
        try {
          await c.close();
          result.closed.push(c.name);
        } catch {
          result.failed.push(c.name);
        }
      }
    })();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    });
    const outcome = await Promise.race([work.then(() => 'done' as const), timeout]);
    if (timer) clearTimeout(timer);
    result.timedOut = outcome === 'timeout';
    return result;
  }

  return {
    register(closer: Closer): void {
      closers.push(closer);
    },
    /** Starts shutdown once; later calls return the same promise. */
    shutdown(): Promise<ShutdownResult> {
      running ??= runAll();
      return running;
    },
  };
}

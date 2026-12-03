/**
 * The outbox polling loop (LLD §7.1). Runs `tick` repeatedly with a short idle delay; stops
 * cleanly on request, waiting for the current tick to finish (NFR-014).
 */
export function startLoop(
  tick: () => Promise<{ ran: number }>,
  opts: { idleMs: number; onError: (err: unknown) => void },
) {
  let stopping = false;
  let wake: (() => void) | undefined;
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(t);
        resolve();
      };
    });
  const done = (async () => {
    while (!stopping) {
      let ran = 0;
      try {
        ran = (await tick()).ran;
      } catch (err) {
        opts.onError(err);
      }
      if (!stopping && ran === 0) await sleep(opts.idleMs);
    }
  })();
  return {
    async stop(): Promise<void> {
      stopping = true;
      wake?.();
      await done;
    },
  };
}

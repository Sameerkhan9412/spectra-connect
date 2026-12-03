'use client';

import { useEffect, useState } from 'react';

/**
 * Polls `fetcher` every `ms` while `active(value)` is true (queued work, 5d). Stops on unmount.
 * Realtime updates replace this with SSE in 5g (ADR-005).
 */
export function usePoll<T>(
  fetcher: () => Promise<T>,
  active: (value: T | undefined) => boolean,
  ms = 1500,
  deps: unknown[] = [],
): T | undefined {
  const [value, setValue] = useState<T>();
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const v = await fetcher();
      if (cancelled) return;
      setValue(v);
      if (active(v)) timer = setTimeout(() => void tick(), ms);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- restart only when the caller's deps change
  }, deps);
  return value;
}

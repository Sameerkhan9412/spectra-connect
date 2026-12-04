/**
 * Small fixed-window limiter per key, in process memory (5d review 5d-14). It protects the
 * unauthenticated webhook route from one client making the server buffer many large bodies.
 * Per-instance on purpose (ADR-015, D-074: no Redis): a first-line flood guard in front of
 * signature checks, kept in memory so a flood never turns into database writes (SEC-004).
 */
export function createFixedWindowLimiter(limit: number, windowMs: number, maxKeys = 10_000) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return {
    /** Returns true when the request is allowed. */
    take(key: string, now = Date.now()): boolean {
      const cur = hits.get(key);
      if (!cur || cur.resetAt <= now) {
        if (hits.size >= maxKeys) {
          for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
          if (hits.size >= maxKeys) hits.delete(hits.keys().next().value as string);
        }
        hits.set(key, { count: 1, resetAt: now + windowMs });
        return true;
      }
      cur.count++;
      return cur.count <= limit;
    },
  };
}

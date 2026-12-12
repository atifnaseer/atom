// Per-token rate limit and Origin check for /api/mcp. No I/O; kept in this
// server process's memory (one UI server, like the confirmations).

/** A sliding one-minute window per key (the token's credential id). */
export type RateLimiter = {
  /** Counts one request; null when allowed, else seconds to wait. */
  hit(key: string, limit: number, now: number): number | null;
};

const WINDOW_MS = 60_000;
/** Keys kept at most; the stalest are dropped beyond this. */
const MAX_KEYS = 10_000;

export function createRateLimiter(): RateLimiter {
  const hits = new Map<string, number[]>();
  return {
    hit(key, limit, now) {
      const recent = (hits.get(key) ?? []).filter((t) => t > now - WINDOW_MS);
      if (recent.length >= limit) {
        hits.set(key, recent);
        return Math.max(1, Math.ceil((recent[0] + WINDOW_MS - now) / 1000));
      }
      recent.push(now);
      hits.delete(key);
      hits.set(key, recent);
      while (hits.size > MAX_KEYS) {
        const oldest = hits.keys().next().value;
        if (oldest === undefined) break;
        hits.delete(oldest);
      }
      return null;
    },
  };
}

/** One limiter per server process (survives dev hot reloads). */
export function sharedRateLimiter(): RateLimiter {
  const g = globalThis as { __ejadMcpRateLimiter?: RateLimiter };
  g.__ejadMcpRateLimiter ??= createRateLimiter();
  return g.__ejadMcpRateLimiter;
}

/**
 * DNS-rebinding protection: a request with an Origin header must come from
 * an allowed origin. Agents that are not browsers send no Origin.
 */
export function originAllowed(
  origin: string | null,
  allowed: string[],
): boolean {
  if (origin === null) return true;
  return allowed.includes(origin);
}

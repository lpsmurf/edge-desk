/**
 * Per-IP token buckets for the ticket routes, so one browser (or script) cannot burn the shared
 * Phoenix / RPC rate limit. In-memory and per server instance: a guard, not an accounting system.
 */

export interface TokenBucketOptions {
  /** Burst size and refill amount per window. */
  capacity: number;
  /** Refill window in ms (capacity tokens per window, refilled continuously). */
  windowMs: number;
  /** Most clients tracked; the oldest are dropped beyond this. */
  maxKeys?: number;
  now?: () => number;
}

export interface RateDecision {
  ok: boolean;
  /** Seconds until one token is available again (0 when ok). */
  retryAfterSec: number;
}

export function createRateLimiter(opts: TokenBucketOptions) {
  const now = opts.now ?? Date.now;
  const maxKeys = opts.maxKeys ?? 10_000;
  const perMs = opts.capacity / opts.windowMs;
  const buckets = new Map<string, { tokens: number; at: number }>();
  return (key: string): RateDecision => {
    const t = now();
    const prev = buckets.get(key);
    const tokens = prev ? Math.min(opts.capacity, prev.tokens + (t - prev.at) * perMs) : opts.capacity;
    buckets.delete(key); // re-insert to keep Map order = least recently used first
    if (tokens < 1) {
      buckets.set(key, { tokens, at: t });
      return { ok: false, retryAfterSec: Math.ceil((1 - tokens) / perMs / 1000) };
    }
    buckets.set(key, { tokens: tokens - 1, at: t });
    if (buckets.size > maxKeys) {
      const oldest = buckets.keys().next().value;
      if (oldest !== undefined) buckets.delete(oldest);
    }
    return { ok: true, retryAfterSec: 0 };
  };
}

/** Client IP from the proxy headers (first hop), else a single shared bucket. */
export function clientKey(headers: Headers): string {
  const fwd = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return fwd || headers.get("x-real-ip")?.trim() || "local";
}

export function rateLimitedResponse(retryAfterSec: number): Response {
  return Response.json(
    { code: "rate-limited", message: "Too many requests; try again shortly." },
    { status: 429, headers: { "cache-control": "no-store", "retry-after": String(retryAfterSec) } },
  );
}

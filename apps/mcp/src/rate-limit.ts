// In-process token bucket per tool (MCP tools spec: servers MUST rate limit tool invocations).
// Shared by every McpServer instance the stdio entry builds, so limits hold across instances.

export interface RateLimitConfig {
  /** Sustained calls per minute per tool. */
  perMinute: number;
  /** Calls allowed back to back before the sustained rate applies. */
  burst: number;
}

export const DEFAULT_RATE_LIMIT: RateLimitConfig = { perMinute: 60, burst: 20 };

/** EDGE_MCP_RATE_PER_MIN / EDGE_MCP_RATE_BURST; invalid or missing values fall back to the defaults. */
export function rateLimitFromEnv(env: Record<string, string | undefined>): RateLimitConfig {
  const num = (v: string | undefined, dflt: number) => {
    const n = v === undefined || v === "" ? Number.NaN : Number(v);
    return Number.isFinite(n) && n > 0 ? n : dflt;
  };
  return {
    perMinute: num(env.EDGE_MCP_RATE_PER_MIN, DEFAULT_RATE_LIMIT.perMinute),
    burst: Math.max(1, Math.floor(num(env.EDGE_MCP_RATE_BURST, DEFAULT_RATE_LIMIT.burst))),
  };
}

export interface RateLimiter {
  /** Takes one token for the tool; returns null when allowed, else the refusal message. */
  take(tool: string): string | null;
  /** Optional: told when an allowed call finished (the hosted server counts usage with it). */
  done?(tool: string, isError: boolean): void;
}

export function createRateLimiter(
  config: RateLimitConfig = DEFAULT_RATE_LIMIT,
  clock: () => number = Date.now,
): RateLimiter {
  const perMs = config.perMinute / 60_000;
  const buckets = new Map<string, { tokens: number; atMs: number }>();
  return {
    take(tool) {
      const nowMs = clock();
      const b = buckets.get(tool) ?? { tokens: config.burst, atMs: nowMs };
      b.tokens = Math.min(config.burst, b.tokens + Math.max(0, nowMs - b.atMs) * perMs);
      b.atMs = nowMs;
      buckets.set(tool, b);
      if (b.tokens >= 1) {
        b.tokens -= 1;
        return null;
      }
      const retrySec = Math.ceil((1 - b.tokens) / perMs / 1000);
      return `rate limited: ${tool} allows ${config.perMinute} calls per minute (burst ${config.burst}); retry in ${retrySec} s`;
    },
  };
}

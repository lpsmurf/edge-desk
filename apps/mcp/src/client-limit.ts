// Per-client state, rate limits and concurrency for the hosted server (spec 029 FR-006, FR-008).
// In-process: one server process is the deployment unit.
import { createRateLimiter, type RateLimiter } from "./rate-limit.js";

/**
 * A client's limiter: its own budget across all tools, a tighter one for heavy tools, then the shared
 * per-tool budget that protects the server's upstream quotas. The first refusal wins.
 */
export function createHostedLimiter(opts: {
  client: RateLimiter;
  heavy: RateLimiter;
  heavyTools: readonly string[];
  global: RateLimiter;
}): RateLimiter {
  const heavy = new Set(opts.heavyTools);
  return {
    take(tool) {
      const own = opts.client.take("all tools");
      if (own !== null) return own;
      if (heavy.has(tool)) {
        const h = opts.heavy.take(tool);
        if (h !== null) return h;
      }
      const g = opts.global.take(tool);
      return g === null ? null : `server busy: ${g}`;
    },
  };
}

/**
 * Per-client entries. Admission of a new client is rate-limited, and at capacity only clients idle longer
 * than idleMs are dropped: a flood of new identities is refused instead of evicting active clients.
 */
export class ClientRegistry<T> {
  private readonly entries = new Map<string, { value: T; seenMs: number }>();

  constructor(
    private readonly maxClients: number,
    private readonly idleMs: number,
    private readonly clock: () => number = Date.now,
    private readonly admission: RateLimiter = { take: () => null },
  ) {}

  /** The client's entry, creating it when admitted; undefined when a new client is refused. */
  get(tag: string, create: () => T): T | undefined {
    const nowMs = this.clock();
    const hit = this.entries.get(tag);
    if (hit) {
      // Re-insert so Map order stays least-recently-seen first.
      this.entries.delete(tag);
      hit.seenMs = nowMs;
      this.entries.set(tag, hit);
      return hit.value;
    }
    for (const [k, e] of this.entries) {
      if (nowMs - e.seenMs <= this.idleMs) break;
      this.entries.delete(k);
    }
    if (this.entries.size >= this.maxClients) return undefined;
    if (this.admission.take("new client") !== null) return undefined;
    const value = create();
    this.entries.set(tag, { value, seenMs: nowMs });
    return value;
  }

  /** The client's entry if it exists; never creates one. */
  peek(tag: string): T | undefined {
    return this.entries.get(tag)?.value;
  }

  get size(): number {
    return this.entries.size;
  }
}

/** Counts in-flight requests per client and overall; enter() returns false when either cap is reached. */
export class ConcurrencyGate {
  private readonly perClient = new Map<string, number>();
  private total = 0;

  constructor(
    private readonly clientMax: number,
    private readonly globalMax: number,
  ) {}

  enter(tag: string): boolean {
    const n = this.perClient.get(tag) ?? 0;
    if (n >= this.clientMax || this.total >= this.globalMax) return false;
    this.perClient.set(tag, n + 1);
    this.total += 1;
    return true;
  }

  leave(tag: string): void {
    const n = this.perClient.get(tag) ?? 0;
    if (n <= 1) this.perClient.delete(tag);
    else this.perClient.set(tag, n - 1);
    this.total = Math.max(0, this.total - 1);
  }

  get inFlight(): number {
    return this.total;
  }
}

export { createRateLimiter };

// Limits for the hosted server (spec 029 FR-008/FR-016): a pre-auth bucket per client IP, then per user
// (AuthKit sub) token buckets, a daily cap, global per-tool buckets and in-flight caps. In-process: one
// server process is the whole deployment. Maps are bounded and idle entries are evicted.
import type { HostedLimits } from "./hosted-config.js";
import type { RateLimiter } from "./rate-limit.js";
import { nextUtcMidnight, type UsageStore } from "./usage-store.js";

/** Tools with the tighter per-user rate (they hit Solana RPC and Phoenix). */
export const HEAVY_TOOLS: ReadonlySet<string> = new Set([
  "prepare_ticket",
  "prepare_ticket_idea",
  "world_book_exposure",
]);
/**
 * Calls that read data with Edge Desk's World key (World live only): the World idea tools, and
 * prepare_ticket with an idea id (server.ts charges that as prepare_ticket_idea).
 */
export const WORLD_KEY_TOOLS: ReadonlySet<string> = new Set([
  "list_ideas",
  "explain_idea",
  "prepare_ticket_idea",
]);

const IDLE_MS = 10 * 60_000;
const MAX_IP_ENTRIES = 10_000;

/** A token bucket: `perMinute` sustained, `burst` back to back. */
export class Bucket {
  private tokens: number;
  private atMs: number;
  constructor(
    private readonly perMinute: number,
    private readonly burst: number,
    nowMs: number,
  ) {
    this.tokens = burst;
    this.atMs = nowMs;
  }
  private refill(nowMs: number) {
    this.tokens = Math.min(
      this.burst,
      this.tokens + Math.max(0, nowMs - this.atMs) * (this.perMinute / 60_000),
    );
    this.atMs = nowMs;
  }
  /** True when a token is available now (takes nothing). */
  has(nowMs: number): boolean {
    this.refill(nowMs);
    return this.tokens >= 1;
  }
  take(nowMs: number): void {
    this.refill(nowMs);
    this.tokens -= 1;
  }
  /** When the next token is available, ms since epoch. */
  nextAtMs(nowMs: number): number {
    this.refill(nowMs);
    if (this.tokens >= 1) return nowMs;
    return nowMs + Math.ceil((1 - this.tokens) / (this.perMinute / 60_000));
  }
  get lastMs(): number {
    return this.atMs;
  }
}

const limitedMessage = (which: string, resetAtMs: number) =>
  `rate limited: ${which}, resets at ${new Date(resetAtMs).toISOString()}`;

/** Pre-auth requests per IP (or other client key). Returns null when allowed, else seconds to wait. */
export interface IpLimiter {
  take(key: string): number | null;
}

export function createIpLimiter(perMinute: number, clock: () => number = Date.now): IpLimiter {
  const buckets = new Map<string, Bucket>();
  return {
    take(key) {
      const nowMs = clock();
      let b = buckets.get(key);
      if (!b) {
        if (buckets.size >= MAX_IP_ENTRIES) {
          for (const [k, v] of buckets) if (nowMs - v.lastMs > 60_000) buckets.delete(k);
          // Still full: drop the oldest entries (insertion order) rather than grow without bound.
          for (const k of buckets.keys()) {
            if (buckets.size < MAX_IP_ENTRIES) break;
            buckets.delete(k);
          }
        }
        b = new Bucket(perMinute, perMinute, nowMs);
        buckets.set(key, b);
      }
      if (!b.has(nowMs)) return Math.max(1, Math.ceil((b.nextAtMs(nowMs) - nowMs) / 1000));
      b.take(nowMs);
      return null;
    },
  };
}

export type InFlight = "ok" | "user" | "global";

export interface UserLimits {
  /**
   * A RateLimiter for one user's request (what createServer uses). `onTool` sees the tool name of each
   * call (for the request log); usage is recorded per call.
   */
  forUser(sub: string, onTool?: (tool: string) => void): RateLimiter;
  /** Takes an in-flight slot: "ok", or which cap is full ("user" → 429, "global" → 503). */
  acquire(sub: string): InFlight;
  release(sub: string): void;
}

export function createUserLimits(
  limits: HostedLimits,
  usage: Pick<UsageStore, "record" | "callsToday" | "toolCallsToday">,
  clock: () => number = Date.now,
): UserLimits {
  /** share: this user's slice of each global per-tool bucket (fair share across accounts). */
  const users = new Map<string, { all: Bucket; heavy: Bucket; share: Map<string, Bucket> }>();
  const sharePerMinute = Math.max(1, limits.globalToolPerMinute * limits.userGlobalShare);
  const shareBurst = Math.max(1, Math.floor(limits.globalToolBurst * limits.userGlobalShare));
  const global = new Map<string, Bucket>();
  const inFlight = new Map<string, number>();
  /** Calls admitted but not yet done, per user: counted against the daily caps so parallel calls
   * cannot spend the same remaining allowance twice. */
  const pendingAll = new Map<string, number>();
  const pendingWorld = new Map<string, number>();
  const bump = (m: Map<string, number>, sub: string, by: number) => {
    const n = (m.get(sub) ?? 0) + by;
    if (n <= 0) m.delete(sub);
    else m.set(sub, n);
  };
  let inFlightTotal = 0;

  const userBuckets = (sub: string, nowMs: number) => {
    let u = users.get(sub);
    if (u) {
      // Most recently active last, so eviction drops the idlest users first.
      users.delete(sub);
      users.set(sub, u);
      return u;
    }
    if (users.size >= limits.maxUsers) {
      for (const [k, v] of users)
        if (nowMs - Math.max(v.all.lastMs, v.heavy.lastMs) > IDLE_MS) users.delete(k);
      // Still full: drop the least recently active (a dropped user starts with fresh buckets).
      for (const k of users.keys()) {
        if (users.size < limits.maxUsers) break;
        users.delete(k);
      }
    }
    const heavyBurst = Math.max(1, Math.min(limits.userBurst, Math.ceil(limits.heavyPerMinute / 2)));
    u = {
      all: new Bucket(limits.userPerMinute, limits.userBurst, nowMs),
      heavy: new Bucket(limits.heavyPerMinute, heavyBurst, nowMs),
      share: new Map(),
    };
    users.set(sub, u);
    return u;
  };

  const globalBucket = (tool: string, nowMs: number) => {
    let b = global.get(tool);
    if (!b) {
      b = new Bucket(limits.globalToolPerMinute, limits.globalToolBurst, nowMs);
      global.set(tool, b);
    }
    return b;
  };

  return {
    forUser(sub, onTool) {
      return {
        take(tool) {
          onTool?.(tool);
          const nowMs = clock();
          const refuse = (msg: string) => {
            usage.record(sub, tool, "limited");
            return msg;
          };
          const isWorld = WORLD_KEY_TOOLS.has(tool);
          if (usage.callsToday(sub) + (pendingAll.get(sub) ?? 0) >= limits.dailyCap) {
            return refuse(
              limitedMessage(`daily cap of ${limits.dailyCap} tool calls`, nextUtcMidnight(nowMs)),
            );
          }
          if (
            isWorld &&
            usage.toolCallsToday(sub, WORLD_KEY_TOOLS) + (pendingWorld.get(sub) ?? 0) >=
              limits.worldUserDailyCap
          ) {
            return refuse(
              limitedMessage(
                `daily cap of ${limits.worldUserDailyCap} World idea calls (list_ideas, explain_idea, prepare_ticket with an idea id)`,
                nextUtcMidnight(nowMs),
              ),
            );
          }
          const u = userBuckets(sub, nowMs);
          if (!u.all.has(nowMs)) {
            return refuse(
              limitedMessage(`${limits.userPerMinute} tool calls per minute`, u.all.nextAtMs(nowMs)),
            );
          }
          const heavy = HEAVY_TOOLS.has(tool);
          if (heavy && !u.heavy.has(nowMs)) {
            return refuse(
              limitedMessage(
                `${tool} allows ${limits.heavyPerMinute} calls per minute`,
                u.heavy.nextAtMs(nowMs),
              ),
            );
          }
          let share = u.share.get(tool);
          if (!share) {
            share = new Bucket(sharePerMinute, shareBurst, nowMs);
            u.share.set(tool, share);
          }
          if (!share.has(nowMs)) {
            return refuse(
              limitedMessage(
                `${tool} allows ${Math.floor(sharePerMinute)} calls per minute per user (fair share)`,
                share.nextAtMs(nowMs),
              ),
            );
          }
          const g = globalBucket(tool, nowMs);
          if (!g.has(nowMs)) {
            return refuse(limitedMessage(`${tool} is busy server-wide`, g.nextAtMs(nowMs)));
          }
          u.all.take(nowMs);
          if (heavy) u.heavy.take(nowMs);
          share.take(nowMs);
          g.take(nowMs);
          bump(pendingAll, sub, 1);
          if (isWorld) bump(pendingWorld, sub, 1);
          return null;
        },
        done(tool, isError) {
          // Record first, then release the reservation, so the count never dips in between.
          usage.record(sub, tool, isError ? "error" : "ok");
          bump(pendingAll, sub, -1);
          if (WORLD_KEY_TOOLS.has(tool)) bump(pendingWorld, sub, -1);
        },
      };
    },

    acquire(sub) {
      if (inFlightTotal >= limits.globalMaxInFlight) return "global";
      const n = inFlight.get(sub) ?? 0;
      if (n >= limits.userMaxInFlight) return "user";
      inFlight.set(sub, n + 1);
      inFlightTotal += 1;
      return "ok";
    },

    release(sub) {
      const n = inFlight.get(sub) ?? 0;
      if (n <= 0) return;
      if (n === 1) inFlight.delete(sub);
      else inFlight.set(sub, n - 1);
      inFlightTotal -= 1;
    },
  };
}

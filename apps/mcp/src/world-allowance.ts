// Protects Edge Desk's World API key on the hosted server when World live is on. A live scan takes no
// user input, so one scan is shared by every signed-in user for a short time (concurrent callers wait
// for the same scan) and the number of upstream scans per UTC day is capped. Per-user World caps live in
// client-limit.ts; this is the server-wide backstop. With stateFile set, the day's count is saved after
// every scan and restored at start, so a restart does not hand out a fresh daily budget.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { anyStale, type Idea } from "@edge-desk/core";
import type { ScanSource } from "./handlers.js";
import { nextUtcMidnight, utcDay } from "./usage-store.js";

export const WORLD_DAILY_ALLOWANCE_USED =
  "Edge Desk's shared World data allowance for today is used up; it resets at 00:00 UTC.";

/**
 * A reused scan is re-checked at response time: an idea whose live inputs have gone stale since the scan
 * is no longer actionable and carries no stake (reason "stale-input"). Returns a copy; the cache keeps
 * the original.
 */
export function withCurrentActionability<T extends { ideas: Idea[] }>(env: T, nowMs: number): T {
  if (!Array.isArray(env.ideas)) return env;
  let changed = false;
  const ideas = env.ideas.map((idea) => {
    if (!idea.actionable || !anyStale(idea.inputs, nowMs)) return idea;
    changed = true;
    return {
      ...idea,
      actionable: false,
      reason: "stale-input" as const,
      suggestedStakeCash: 0,
      kellyFraction: 0,
    };
  });
  return changed ? { ...env, ideas } : env;
}

export interface SharedScanOptions {
  /** How long one scan result is reused, ms. */
  ttlMs: number;
  /** Upstream scans allowed per UTC day across all users. */
  perDay: number;
  clock?: () => number;
  /** Where the day's scan count is kept across restarts ({"date","count"}). Unset: memory only. */
  stateFile?: string;
  /** Called with a fixed message when the count cannot be saved (never the path's contents). */
  onError?: (message: string) => void;
}

/** Reads a saved scan count; anything unreadable counts as nothing saved. */
export function readScanCount(file: string): { date: string; count: number } | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof raw !== "object" || raw === null) return null;
    const { date, count } = raw as { date?: unknown; count?: unknown };
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return null;
    return { date, count };
  } catch {
    return null;
  }
}

export interface SharedScan {
  source: ScanSource;
  /** Upstream scans started today (UTC). */
  scansToday(): number;
}

export function sharedScan(upstream: ScanSource, opts: SharedScanOptions): SharedScan {
  const clock = opts.clock ?? Date.now;
  type Result = Awaited<ReturnType<ScanSource>>;
  let cached: { value: Result; atMs: number } | undefined;
  let inFlight: Promise<Result> | undefined;
  let day = "";
  let count = 0;
  const saved = opts.stateFile === undefined ? null : readScanCount(opts.stateFile);
  if (saved !== null && saved.date === utcDay(clock())) {
    day = saved.date;
    count = saved.count;
  }

  const save = () => {
    if (opts.stateFile === undefined) return;
    try {
      mkdirSync(dirname(opts.stateFile), { recursive: true, mode: 0o700 });
      const tmp = `${opts.stateFile}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ date: day, count })}\n`, { mode: 0o600 });
      renameSync(tmp, opts.stateFile);
    } catch {
      opts.onError?.("world-scan-count-save-failed");
    }
  };

  const countToday = (nowMs: number) => {
    const d = utcDay(nowMs);
    if (d !== day) {
      day = d;
      count = 0;
    }
    return count;
  };

  const source: ScanSource = () => {
    const nowMs = clock();
    if (cached && nowMs - cached.atMs < opts.ttlMs)
      return Promise.resolve(withCurrentActionability(cached.value, nowMs));
    if (inFlight) return inFlight.then((value) => withCurrentActionability(value, clock()));
    if (countToday(nowMs) >= opts.perDay) {
      const resetAt = new Date(nextUtcMidnight(nowMs)).toISOString();
      return Promise.reject(new Error(`${WORLD_DAILY_ALLOWANCE_USED} (${resetAt})`));
    }
    // Every upstream attempt counts, failed ones too: the cap protects the key, not successes.
    count += 1;
    save();
    const p = upstream().then((value) => {
      cached = { value, atMs: clock() };
      return value;
    });
    inFlight = p.finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };

  return { source, scansToday: () => countToday(clock()) };
}

/**
 * Fills WORLD_API_KEY from a systemd credential (LoadCredentialEncrypted=world-api-key:...) when it is
 * not already set. Returns whether the key is now present; never returns or logs the value.
 */
export function loadWorldKeyCredential(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.WORLD_API_KEY?.trim()) return true;
  const dir = env.CREDENTIALS_DIRECTORY?.trim();
  if (!dir) return false;
  const file = join(dir, "world-api-key");
  if (!existsSync(file)) return false;
  const key = readFileSync(file, "utf8").trim();
  if (!key) return false;
  env.WORLD_API_KEY = key;
  return true;
}

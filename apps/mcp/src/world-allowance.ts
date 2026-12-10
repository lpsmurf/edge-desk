// Protects Edge Desk's World API key on the hosted server when World live is on. A live scan takes no
// user input, so one scan is shared by every signed-in user for a short time (concurrent callers wait
// for the same scan) and the number of upstream scans per UTC day is capped. Per-user World caps live in
// client-limit.ts; this is the server-wide backstop. The counter is in memory: a restart resets it.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ScanSource } from "./handlers.js";
import { nextUtcMidnight, utcDay } from "./usage-store.js";

export const WORLD_DAILY_ALLOWANCE_USED =
  "Edge Desk's shared World data allowance for today is used up; it resets at 00:00 UTC.";

export interface SharedScanOptions {
  /** How long one scan result is reused, ms. */
  ttlMs: number;
  /** Upstream scans allowed per UTC day across all users. */
  perDay: number;
  clock?: () => number;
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
    if (cached && nowMs - cached.atMs < opts.ttlMs) return Promise.resolve(cached.value);
    if (inFlight) return inFlight;
    if (countToday(nowMs) >= opts.perDay) {
      const resetAt = new Date(nextUtcMidnight(nowMs)).toISOString();
      return Promise.reject(new Error(`${WORLD_DAILY_ALLOWANCE_USED} (${resetAt})`));
    }
    // Every upstream attempt counts, failed ones too: the cap protects the key, not successes.
    count += 1;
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

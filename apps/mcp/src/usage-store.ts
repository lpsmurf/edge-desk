// Per-user usage record for the hosted server (spec 029 FR-017): per AuthKit user ID (sub), per UTC day,
// per tool: calls, errors and rate-limited refusals. Nothing else: no arguments, results, emails or IPs.
// Held in memory, flushed atomically (temp file + rename) to <dir>/<YYYY-MM-DD>.json.
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface ToolCounts {
  /** Calls that ran (including the ones that ended in an error). */
  calls: number;
  errors: number;
  /** Calls refused by a limit (they did not run). */
  limited: number;
}

/** sub -> tool -> counts, for one UTC day. */
export type DayUsage = Record<string, Record<string, ToolCounts>>;

export interface UsageFile {
  date: string;
  users: DayUsage;
}

export type UsageOutcome = "ok" | "error" | "limited";

export interface UsageStore {
  record(sub: string, tool: string, outcome: UsageOutcome): void;
  /** Calls that ran today (UTC) for this user: what the daily cap counts. */
  callsToday(sub: string): number;
  /** Calls that ran today (UTC) for this user to any of these tools. */
  toolCallsToday(sub: string, tools: ReadonlySet<string>): number;
  /** Writes every day changed since the last flush. */
  flush(): Promise<void>;
  /** Reads today's file (daily caps survive a restart) and deletes files past retention. */
  load(): Promise<void>;
}

const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.json$/;

export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Start of the next UTC day, ms. */
export const nextUtcMidnight = (ms: number): number => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
};

const nonNegInt = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;

/** Parses a usage file defensively: unknown shapes become empty, counts must be non-negative numbers. */
export function parseUsageFile(text: string): UsageFile | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const { date, users } = raw as { date?: unknown; users?: unknown };
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const out: DayUsage = Object.create(null);
  if (typeof users === "object" && users !== null) {
    for (const [sub, tools] of Object.entries(users as Record<string, unknown>)) {
      if (typeof tools !== "object" || tools === null) continue;
      const t: Record<string, ToolCounts> = Object.create(null);
      for (const [tool, c] of Object.entries(tools as Record<string, unknown>)) {
        const x = (c ?? {}) as Record<string, unknown>;
        t[tool] = { calls: nonNegInt(x.calls), errors: nonNegInt(x.errors), limited: nonNegInt(x.limited) };
      }
      out[sub] = t;
    }
  }
  return { date, users: out };
}

/** Writes a file atomically: a temp file in the same directory, then rename over the target. */
export async function writeFileAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  try {
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/** Reads every day file in the directory, newest first, at most `days` of them. */
export async function readUsageDays(dir: string, days: number): Promise<UsageFile[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const files = names
    .filter((n) => DAY_FILE.test(n))
    .sort()
    .reverse()
    .slice(0, days);
  const out: UsageFile[] = [];
  for (const n of files) {
    const f = parseUsageFile(await readFile(join(dir, n), "utf8").catch(() => ""));
    if (f) out.push(f);
  }
  return out;
}

export function createUsageStore(opts: {
  dir: string;
  retentionDays: number;
  clock?: () => number;
  /** Test hook; defaults to the atomic temp-file + rename write. */
  write?: (path: string, text: string) => Promise<void>;
}): UsageStore {
  const write = opts.write ?? writeFileAtomic;
  const clock = opts.clock ?? Date.now;
  const days = new Map<string, DayUsage>();
  const dirty = new Set<string>();
  /** Bumped on every change to a day: a flush clears "dirty" only if nothing changed while it wrote. */
  const versions = new Map<string, number>();
  /** Flushes run one at a time (the 60 s timer and the shutdown flush can overlap). */
  let flushChain: Promise<void> = Promise.resolve();

  /** The counts for one user and tool on one day, created at zero. */
  const counts = (users: DayUsage, sub: string, tool: string): ToolCounts => {
    let tools = users[sub];
    if (!tools) {
      tools = Object.create(null) as Record<string, ToolCounts>;
      users[sub] = tools;
    }
    let c = tools[tool];
    if (!c) {
      c = { calls: 0, errors: 0, limited: 0 };
      tools[tool] = c;
    }
    return c;
  };

  const day = (date: string): DayUsage => {
    let d = days.get(date);
    if (!d) {
      // Null-prototype maps: keys come from tokens and tool names, never from Object.prototype.
      d = Object.create(null) as DayUsage;
      days.set(date, d);
    }
    return d;
  };

  return {
    record(sub, tool, outcome) {
      const date = utcDay(clock());
      const users = day(date);
      const c = counts(users, sub, tool);
      if (outcome === "limited") c.limited += 1;
      else {
        c.calls += 1;
        if (outcome === "error") c.errors += 1;
      }
      dirty.add(date);
      versions.set(date, (versions.get(date) ?? 0) + 1);
    },

    callsToday(sub) {
      const tools = days.get(utcDay(clock()))?.[sub];
      if (!tools) return 0;
      let n = 0;
      for (const c of Object.values(tools)) n += c.calls;
      return n;
    },

    toolCallsToday(sub, wanted) {
      const tools = days.get(utcDay(clock()))?.[sub];
      if (!tools) return 0;
      let n = 0;
      for (const name of wanted) n += tools[name]?.calls ?? 0;
      return n;
    },

    flush() {
      const run = flushChain.then(async () => {
        if (dirty.size === 0) return;
        await mkdir(opts.dir, { recursive: true, mode: 0o700 });
        const today = utcDay(clock());
        for (const date of [...dirty]) {
          const version = versions.get(date);
          const users = days.get(date) ?? {};
          const file: UsageFile = { date, users };
          await write(join(opts.dir, `${date}.json`), `${JSON.stringify(file)}\n`);
          // A call recorded during the write keeps the day dirty for the next flush.
          if (versions.get(date) !== version) continue;
          dirty.delete(date);
          // Past days are on disk now; only today stays in memory.
          if (date !== today) {
            days.delete(date);
            versions.delete(date);
          }
        }
      });
      flushChain = run.catch(() => undefined);
      return run;
    },

    async load() {
      const nowMs = clock();
      const today = utcDay(nowMs);
      let names: string[] = [];
      try {
        names = await readdir(opts.dir);
      } catch {
        // No directory yet: nothing recorded.
      }
      const cutoff = utcDay(nowMs - opts.retentionDays * 86_400_000);
      for (const n of names) {
        const m = DAY_FILE.exec(n);
        if (m?.[1] !== undefined && m[1] < cutoff) await rm(join(opts.dir, n), { force: true });
      }
      if (!names.includes(`${today}.json`)) return;
      const f = parseUsageFile(await readFile(join(opts.dir, `${today}.json`), "utf8").catch(() => ""));
      if (!f || f.date !== today) return;
      // Merge: counts recorded before load() was called are kept.
      const users = day(today);
      for (const [sub, tools] of Object.entries(f.users)) {
        for (const [tool, c] of Object.entries(tools)) {
          const cur = counts(users, sub, tool);
          cur.calls += c.calls;
          cur.errors += c.errors;
          cur.limited += c.limited;
        }
      }
    },
  };
}

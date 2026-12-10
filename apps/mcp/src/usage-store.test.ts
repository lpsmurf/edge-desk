import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createUsageStore, nextUtcMidnight, parseUsageFile, readUsageDays } from "./usage-store.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "edge-usage-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const T0 = Date.parse("2026-12-10T12:00:00Z");

describe("usage store", () => {
  it("counts per user/day/tool and flushes atomically to <date>.json", async () => {
    const clock = { now: T0 };
    const s = createUsageStore({ dir, retentionDays: 90, clock: () => clock.now });
    s.record("user_a", "evaluate_world_market", "ok");
    s.record("user_a", "evaluate_world_market", "error");
    s.record("user_a", "evaluate_world_market", "limited");
    s.record("user_b", "prepare_ticket", "ok");
    expect(s.callsToday("user_a")).toBe(2);
    await s.flush();
    expect(readdirSync(dir)).toEqual(["2026-12-10.json"]);
    const f = parseUsageFile(readFileSync(join(dir, "2026-12-10.json"), "utf8"));
    expect(f?.users.user_a?.evaluate_world_market).toEqual({ calls: 2, errors: 1, limited: 1 });
    // Only user IDs, tool names and counts are stored.
    expect(Object.keys(f ?? {}).sort()).toEqual(["date", "users"]);
  });

  it("daily cap survives a restart: today's file is loaded and merged", async () => {
    const clock = { now: T0 };
    const a = createUsageStore({ dir, retentionDays: 90, clock: () => clock.now });
    for (let i = 0; i < 5; i++) a.record("u", "ledger_summary", "ok");
    await a.flush();
    const b = createUsageStore({ dir, retentionDays: 90, clock: () => clock.now });
    b.record("u", "ledger_summary", "ok");
    await b.load();
    expect(b.callsToday("u")).toBe(6);
    clock.now = nextUtcMidnight(T0);
    expect(b.callsToday("u")).toBe(0);
  });

  it("deletes files past retention at load and ignores junk files", async () => {
    writeFileSync(join(dir, "2026-01-01.json"), '{"date":"2026-01-01","users":{}}');
    writeFileSync(join(dir, "2026-12-01.json"), '{"date":"2026-12-01","users":{"u":{"t":{"calls":3}}}}');
    writeFileSync(join(dir, "notes.txt"), "keep");
    const s = createUsageStore({ dir, retentionDays: 90, clock: () => T0 });
    await s.load();
    expect(readdirSync(dir).sort()).toEqual(["2026-12-01.json", "notes.txt"]);
    const days = await readUsageDays(dir, 7);
    expect(days.map((d) => d.date)).toEqual(["2026-12-01"]);
    expect(days[0]?.users.u?.t).toEqual({ calls: 3, errors: 0, limited: 0 });
  });

  it("parses defensively", () => {
    expect(parseUsageFile("nope")).toBeNull();
    expect(parseUsageFile('{"date":"x"}')).toBeNull();
    const f = parseUsageFile('{"date":"2026-12-10","users":{"__proto__":{"t":{"calls":-1}},"u":5}}');
    expect(({} as Record<string, unknown>).t).toBeUndefined();
    expect(f?.users.u).toBeUndefined();
  });

  it("a day rollover writes both days and keeps only today in memory", async () => {
    const clock = { now: Date.parse("2026-12-10T23:59:59Z") };
    const s = createUsageStore({ dir, retentionDays: 90, clock: () => clock.now });
    s.record("u", "t", "ok");
    clock.now = Date.parse("2026-12-11T00:00:01Z");
    s.record("u", "t", "ok");
    await s.flush();
    expect(readdirSync(dir).sort()).toEqual(["2026-12-10.json", "2026-12-11.json"]);
    expect(s.callsToday("u")).toBe(1);
  });

  it("toolCallsToday counts only the named tools and only calls that ran", () => {
    const s = createUsageStore({
      dir: "/nonexistent",
      retentionDays: 90,
      clock: () => Date.parse("2026-12-10T12:00:00Z"),
    });
    s.record("u", "list_ideas", "ok");
    s.record("u", "explain_idea", "error");
    s.record("u", "list_ideas", "limited");
    s.record("u", "ledger_summary", "ok");
    const world = new Set(["list_ideas", "explain_idea"]);
    expect(s.toolCallsToday("u", world)).toBe(2);
    expect(s.toolCallsToday("nobody", world)).toBe(0);
  });

  it("a call recorded while a flush is writing is not lost, and flushes run one at a time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "usage-race-"));
    try {
      const writes: string[] = [];
      let release: (() => void) | undefined;
      let active = 0;
      let maxActive = 0;
      const s = createUsageStore({
        dir,
        retentionDays: 90,
        clock: () => Date.parse("2026-12-10T12:00:00Z"),
        write: async (_path, text) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          writes.push(text);
          if (writes.length === 1) await new Promise<void>((r) => (release = r));
          active -= 1;
        },
      });
      s.record("u", "ledger_summary", "ok");
      const first = s.flush();
      const second = s.flush();
      // Wait until the first write has taken its snapshot, then record during it.
      while (release === undefined) await new Promise((r) => setTimeout(r, 1));
      s.record("u", "ledger_summary", "ok");
      release();
      await first;
      await second;
      expect(maxActive).toBe(1);
      const last = writes.at(-1) ?? "";
      expect(JSON.parse(last).users.u.ledger_summary.calls).toBe(2);
      // Nothing left dirty: another flush writes nothing.
      const before = writes.length;
      await s.flush();
      expect(writes.length).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

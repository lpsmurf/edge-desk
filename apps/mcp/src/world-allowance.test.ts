import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ScanSource } from "./handlers.js";
import { loadWorldKeyCredential, sharedScan, WORLD_DAILY_ALLOWANCE_USED } from "./world-allowance.js";

const T0 = Date.parse("2026-12-10T12:00:00Z");

function upstreamCounter(fail = false) {
  let calls = 0;
  const source = (async () => {
    calls += 1;
    if (fail) throw new Error("upstream down");
    return { scan: calls } as unknown as Awaited<ReturnType<ScanSource>>;
  }) as ScanSource;
  return { source, calls: () => calls };
}

describe("shared World scan", () => {
  it("reuses one scan for every caller within the TTL, then scans again", async () => {
    const clock = { now: T0 };
    const up = upstreamCounter();
    const s = sharedScan(up.source, { ttlMs: 60_000, perDay: 10, clock: () => clock.now });
    const a = await s.source();
    clock.now += 59_000;
    expect(await s.source()).toBe(a);
    expect(up.calls()).toBe(1);
    clock.now += 2_000;
    await s.source();
    expect(up.calls()).toBe(2);
    expect(s.scansToday()).toBe(2);
  });

  it("concurrent callers share one in-flight scan", async () => {
    const up = upstreamCounter();
    const s = sharedScan(up.source, { ttlMs: 60_000, perDay: 10, clock: () => T0 });
    const results = await Promise.all([s.source(), s.source(), s.source()]);
    expect(up.calls()).toBe(1);
    expect(new Set(results).size).toBe(1);
  });

  it("caps upstream scans per UTC day, failed ones included, and resets at midnight", async () => {
    const clock = { now: T0 };
    const up = upstreamCounter(true);
    const s = sharedScan(up.source, { ttlMs: 60_000, perDay: 2, clock: () => clock.now });
    await expect(s.source()).rejects.toThrow("upstream down");
    await expect(s.source()).rejects.toThrow("upstream down");
    await expect(s.source()).rejects.toThrow(WORLD_DAILY_ALLOWANCE_USED);
    expect(up.calls()).toBe(2);
    clock.now = Date.parse("2026-12-11T00:00:01Z");
    await expect(s.source()).rejects.toThrow("upstream down");
    expect(up.calls()).toBe(3);
  });

  it("a failed scan is not cached", async () => {
    let n = 0;
    const flaky = (async () => {
      n += 1;
      if (n === 1) throw new Error("blip");
      return { ok: true } as unknown as Awaited<ReturnType<ScanSource>>;
    }) as ScanSource;
    const s = sharedScan(flaky, { ttlMs: 60_000, perDay: 10, clock: () => T0 });
    await expect(s.source()).rejects.toThrow("blip");
    await expect(s.source()).resolves.toEqual({ ok: true });
  });
});

describe("World key from a systemd credential", () => {
  it("fills WORLD_API_KEY from $CREDENTIALS_DIRECTORY/world-api-key only when unset", () => {
    const dir = mkdtempSync(join(tmpdir(), "creds-"));
    try {
      writeFileSync(join(dir, "world-api-key"), "  from-credential\n");
      const env: NodeJS.ProcessEnv = { CREDENTIALS_DIRECTORY: dir };
      expect(loadWorldKeyCredential(env)).toBe(true);
      expect(env.WORLD_API_KEY).toBe("from-credential");

      const preset: NodeJS.ProcessEnv = { CREDENTIALS_DIRECTORY: dir, WORLD_API_KEY: "already" };
      expect(loadWorldKeyCredential(preset)).toBe(true);
      expect(preset.WORLD_API_KEY).toBe("already");

      expect(loadWorldKeyCredential({})).toBe(false);
      expect(loadWorldKeyCredential({ CREDENTIALS_DIRECTORY: join(dir, "missing") })).toBe(false);
      writeFileSync(join(dir, "world-api-key"), "\n");
      const empty: NodeJS.ProcessEnv = { CREDENTIALS_DIRECTORY: dir };
      expect(loadWorldKeyCredential(empty)).toBe(false);
      expect(empty.WORLD_API_KEY).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runWorldSnapshot, saveWorldSnapshot } from "./world-snapshot.js";

const fx = (name: string): any =>
  JSON.parse(
    readFileSync(new URL(`../../../packages/venue-world/fixtures/mcp/${name}.json`, import.meta.url), "utf8"),
  );
const READ_AT = "2026-12-03T15:00:05Z";
const NOW = Date.parse("2026-12-03T15:00:10Z");
const input = () => ({
  market: fx("WXBTCYR-26LOW-B45K.market"),
  orderbook: fx("WXBTCYR-26LOW-B45K.orderbook"),
  read_at: READ_AT,
});

describe("world-snapshot", () => {
  let dir: string;
  let out: ReturnType<typeof vi.spyOn>;
  let err: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "edge-ws-"));
    out = vi.spyOn(console, "log").mockImplementation(() => undefined);
    err = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes the raw input plus snapshot and savedAt", async () => {
    const r = await saveWorldSnapshot(input(), join(dir, "nested"), NOW);
    if (!r.ok) throw new Error(r.reason);
    expect(r.path.endsWith("WXBTCYR-26LOW-B45K-2026-12-03T15-00-05Z.json")).toBe(true);
    const saved = JSON.parse(readFileSync(r.path, "utf8"));
    expect(saved.market).toEqual(input().market);
    expect(saved.orderbook).toEqual(input().orderbook);
    expect(saved.read_at).toBe(READ_AT);
    expect(saved.snapshot.kind).toBe("barrier-low");
    expect(saved.savedAt).toBe(new Date(NOW).toISOString());
  });

  it("rejects invalid input and writes nothing", async () => {
    const bad = input();
    bad.orderbook.yesMint = "different";
    const r = await saveWorldSnapshot(bad, dir, NOW);
    expect(r.ok).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses to overwrite an existing file", async () => {
    expect((await saveWorldSnapshot(input(), dir, NOW)).ok).toBe(true);
    const again = await saveWorldSnapshot(input(), dir, NOW + 5000);
    expect(again.ok).toBe(false);
    expect(!again.ok && again.reason).toContain("refusing to overwrite");
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it("CLI reads a file, prints the display path and exits 0", async () => {
    const f = join(dir, "in.json");
    writeFileSync(f, JSON.stringify(input()));
    const outDir = join(dir, "out");
    expect(await runWorldSnapshot(["--in", f], { dir: outDir, nowMs: NOW })).toBe(0);
    expect(readdirSync(outDir)).toHaveLength(1);
    expect(out).toHaveBeenCalledWith(expect.stringContaining("saved "));
  });

  it("CLI reads stdin with --in -", async () => {
    const code = await runWorldSnapshot(["--in", "-"], {
      stdin: async () => JSON.stringify(input()),
      dir,
      nowMs: NOW,
    });
    expect(code).toBe(0);
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it("CLI exits 1 with the reason on reject, bad JSON, missing --in", async () => {
    const bad = input();
    bad.read_at = "nope";
    expect(
      await runWorldSnapshot(["--in", "-"], { stdin: async () => JSON.stringify(bad), dir, nowMs: NOW }),
    ).toBe(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("read_at"));
    expect(await runWorldSnapshot(["--in", "-"], { stdin: async () => "{", dir })).toBe(1);
    expect(await runWorldSnapshot([], { dir })).toBe(1);
    expect(existsSync(dir) && readdirSync(dir)).toEqual([]);
  });
});

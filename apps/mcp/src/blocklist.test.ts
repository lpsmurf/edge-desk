import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createBlocklist,
  loadBlocklist,
  parseBlocklist,
  readBlocklist,
  writeBlocklist,
} from "./blocklist.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "edge-block-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("block list", () => {
  it("missing file = nobody blocked; reloads on mtime change, at most every 10 s", async () => {
    const path = join(dir, "sub", "blocked.json");
    const clock = { now: 0 };
    const b = createBlocklist(path, { clock: () => clock.now });
    expect(b.isBlocked("user_1")).toBe(false);
    await writeBlocklist(path, ["user_1"]);
    expect(b.isBlocked("user_1")).toBe(false); // not re-checked yet
    clock.now += 10_000;
    expect(b.isBlocked("user_1")).toBe(true);
    await writeBlocklist(path, []);
    utimesSync(path, new Date(), new Date(Date.now() + 5_000));
    clock.now += 10_000;
    expect(b.isBlocked("user_1")).toBe(false);
  });

  it("a malformed edit keeps the previous list and reports it", async () => {
    const path = join(dir, "blocked.json");
    await writeBlocklist(path, ["user_1"]);
    const errors: string[] = [];
    const clock = { now: 0 };
    const b = createBlocklist(path, { clock: () => clock.now, onError: (m) => errors.push(m) });
    expect(b.isBlocked("user_1")).toBe(true);
    writeFileSync(path, "{oops");
    utimesSync(path, new Date(), new Date(Date.now() + 5_000));
    clock.now += 10_000;
    expect(b.isBlocked("user_1")).toBe(true);
    expect(errors[0]).toMatch(/not reloaded/);
  });

  it("seeded with the startup list, a later bad edit keeps the real list; deleting the file unblocks", async () => {
    const path = join(dir, "blocked.json");
    await writeBlocklist(path, ["user_bad"]);
    const initial = loadBlocklist(path);
    expect(initial.mtimeMs).not.toBeNull();
    const errors: string[] = [];
    const clock = { now: 0 };
    // Edited badly right after startup, before the list was ever re-read.
    writeFileSync(path, "[oops");
    utimesSync(path, new Date(), new Date(Date.now() + 5_000));
    const b = createBlocklist(path, { clock: () => clock.now, onError: (m) => errors.push(m), initial });
    expect(b.isBlocked("user_bad")).toBe(true);
    clock.now += 10_000;
    expect(b.isBlocked("user_bad")).toBe(true);
    expect(errors).toHaveLength(1);
    rmSync(path);
    clock.now += 10_000;
    expect(b.isBlocked("user_bad")).toBe(false);
    expect(() => loadBlocklist(join(dir, "none.json"))).not.toThrow();
    writeFileSync(path, "{}");
    expect(() => loadBlocklist(path)).toThrow(/JSON array/);
  });

  it("parses only arrays of non-empty strings", () => {
    expect([...parseBlocklist('["a", " b "]')]).toEqual(["a", "b"]);
    expect(parseBlocklist("").size).toBe(0);
    expect(() => parseBlocklist('{"a":1}')).toThrow(/JSON array/);
    expect(() => parseBlocklist("[1]")).toThrow(/strings/);
    expect(readBlocklist(join(dir, "none.json")).size).toBe(0);
  });
});

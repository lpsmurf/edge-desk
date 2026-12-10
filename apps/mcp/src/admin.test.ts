import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ADMIN_USAGE, runAdmin } from "./admin.js";

let dir: string;
let out: string[];
const deps = () => ({
  usageDir: join(dir, "usage"),
  blocklistFile: join(dir, "blocked.json"),
  out: (l: string) => out.push(l),
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "edge-admin-"));
  out = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("edge-mcp-admin", () => {
  it("usage: users by calls with limit hits, over the requested days", async () => {
    mkdirSync(join(dir, "usage"));
    const day = (date: string, users: unknown) =>
      writeFileSync(join(dir, "usage", `${date}.json`), JSON.stringify({ date, users }));
    day("2026-12-09", { user_a: { t: { calls: 4, errors: 1, limited: 0 } } });
    day("2026-12-10", {
      user_a: { t: { calls: 1, errors: 0, limited: 2 } },
      user_b: { t: { calls: 9, errors: 0, limited: 0 }, u: { calls: 1, errors: 0, limited: 0 } },
    });
    expect(await runAdmin(["usage", "--days", "7"], deps())).toBe(0);
    expect(out[0]).toMatch(/2026-12-09 .. 2026-12-10\); 2 user/);
    expect(out[2]).toMatch(/^user_b\s+10\s+0\s+0\s+1$/);
    expect(out[3]).toMatch(/^user_a\s+5\s+1\s+2\s+2$/);
    out = [];
    await runAdmin(["usage", "--days", "1", "--top", "1"], deps());
    expect(out).toHaveLength(3);
    expect(await runAdmin(["usage", "--days", "x"], deps())).toBe(2);
  });

  it("block, blocked, unblock", async () => {
    expect(await runAdmin(["block", "user_01ABC"], deps())).toBe(0);
    expect(await runAdmin(["block", "user_01ABC"], deps())).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "blocked.json"), "utf8"))).toEqual(["user_01ABC"]);
    out = [];
    await runAdmin(["blocked"], deps());
    expect(out).toEqual(["user_01ABC"]);
    expect(await runAdmin(["unblock", "user_01ABC"], deps())).toBe(0);
    out = [];
    await runAdmin(["blocked"], deps());
    expect(out).toEqual(["no blocked users"]);
    expect(await runAdmin(["block", "bad id with spaces"], deps())).toBe(2);
    expect(await runAdmin(["block"], deps())).toBe(2);
  });

  it("help and unknown commands", async () => {
    expect(await runAdmin([], deps())).toBe(0);
    expect(out[0]).toBe(ADMIN_USAGE);
    expect(await runAdmin(["nope"], deps())).toBe(2);
  });
});

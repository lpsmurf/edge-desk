import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadLocalEnv, loadLocalEnvAtStartup } from "./env-file.js";

const KEYS = ["EDGE_ENV_FILE_TEST_A", "EDGE_ENV_FILE_TEST_B"];

/** A temp dir that looks like an Edge Desk checkout. */
function checkout(): string {
  const dir = mkdtempSync(join(tmpdir(), "edge-env-"));
  writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(dir, "apps/mcp"), { recursive: true });
  writeFileSync(join(dir, "apps/mcp/package.json"), "{}\n");
  return dir;
}

describe("loadLocalEnv", () => {
  afterEach(() => {
    for (const k of KEYS) delete process.env[k];
    vi.restoreAllMocks();
  });

  it("does nothing outside an Edge Desk checkout (e.g. installed under node_modules)", () => {
    const dir = mkdtempSync(join(tmpdir(), "edge-env-"));
    writeFileSync(join(dir, ".env"), "EDGE_ENV_FILE_TEST_A=from-file\n");
    expect(loadLocalEnv(dir)).toEqual({ loaded: false, reason: "not-a-checkout" });
    expect(process.env.EDGE_ENV_FILE_TEST_A).toBeUndefined();
  });

  it("is a no-op when the checkout has no .env", () => {
    expect(loadLocalEnv(checkout())).toEqual({ loaded: false, reason: "no-file" });
  });

  it("loads the file, and variables already set in the environment win", () => {
    const dir = checkout();
    writeFileSync(join(dir, ".env"), "EDGE_ENV_FILE_TEST_A=from-file\nEDGE_ENV_FILE_TEST_B=from-file\n");
    process.env.EDGE_ENV_FILE_TEST_A = "from-env";
    expect(loadLocalEnv(dir)).toEqual({ loaded: true, path: join(dir, ".env") });
    expect(process.env.EDGE_ENV_FILE_TEST_A).toBe("from-env");
    expect(process.env.EDGE_ENV_FILE_TEST_B).toBe("from-file");
  });

  it("never throws on an unreadable .env; startup reports it on stderr only", () => {
    const dir = checkout();
    mkdirSync(join(dir, ".env")); // a directory: loadEnvFile fails with EISDIR
    const r = loadLocalEnv(dir);
    expect(r.loaded).toBe(false);
    expect(r.loaded === false && r.reason).toBe("unreadable");
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    expect(() => loadLocalEnvAtStartup(dir)).not.toThrow();
    expect(err).toHaveBeenCalledTimes(1);
    expect(String(err.mock.calls[0]?.[0])).toMatch(/ignoring .*\.env/);
    expect(out).not.toHaveBeenCalled();
  });
});

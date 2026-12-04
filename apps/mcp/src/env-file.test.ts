import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadLocalEnv } from "./env-file.js";

const KEYS = ["EDGE_ENV_FILE_TEST_A", "EDGE_ENV_FILE_TEST_B"];

describe("loadLocalEnv", () => {
  afterEach(() => {
    for (const k of KEYS) delete process.env[k];
  });

  it("returns null and changes nothing when there is no .env", () => {
    const dir = mkdtempSync(join(tmpdir(), "edge-env-"));
    expect(loadLocalEnv(dir)).toBeNull();
    expect(process.env.EDGE_ENV_FILE_TEST_A).toBeUndefined();
  });

  it("loads the file, and variables already set in the environment win", () => {
    const dir = mkdtempSync(join(tmpdir(), "edge-env-"));
    writeFileSync(join(dir, ".env"), "EDGE_ENV_FILE_TEST_A=from-file\nEDGE_ENV_FILE_TEST_B=from-file\n");
    process.env.EDGE_ENV_FILE_TEST_A = "from-env";
    expect(loadLocalEnv(dir)).toBe(join(dir, ".env"));
    expect(process.env.EDGE_ENV_FILE_TEST_A).toBe("from-env");
    expect(process.env.EDGE_ENV_FILE_TEST_B).toBe("from-file");
  });
});

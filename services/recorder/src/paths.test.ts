import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  calibrationLedgerPath,
  DATA_DIR,
  leaderboardPath,
  paperLedgerPath,
  REPO_ROOT,
  tradersCachePath,
} from "./paths.js";

describe("canonical paths", () => {
  it("resolves the repo root from the package location, not cwd", () => {
    expect(existsSync(resolve(REPO_ROOT, "pnpm-workspace.yaml"))).toBe(true);
    const cwd = process.cwd();
    process.chdir(resolve(REPO_ROOT, "apps"));
    try {
      expect(calibrationLedgerPath({})).toBe(resolve(REPO_ROOT, "data/calibration.jsonl"));
    } finally {
      process.chdir(cwd);
    }
  });
  it("places every file under the repo-root data dir", () => {
    expect(DATA_DIR).toBe(resolve(REPO_ROOT, "data"));
    expect(paperLedgerPath()).toBe(resolve(DATA_DIR, "ledger.jsonl"));
    expect(leaderboardPath()).toBe(resolve(DATA_DIR, "leaderboard.json"));
    expect(tradersCachePath()).toBe(resolve(DATA_DIR, "traders.json"));
  });
  it("honours the CALIBRATION_LEDGER override", () => {
    expect(calibrationLedgerPath({ CALIBRATION_LEDGER: "/tmp/x.jsonl" })).toBe("/tmp/x.jsonl");
  });
});

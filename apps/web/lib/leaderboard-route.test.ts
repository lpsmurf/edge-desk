import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleLeaderboardRequest, pickLeaderboardFile } from "./leaderboard-route";

const row = {
  authority: "So11111111111111111111111111111111111111112",
  trips: 20,
  eligibleTrips: 18,
  netPnlUsd: 12.5,
  winRate: 0.55,
  percentile: 0.9,
  verdict: "likely-skill",
  openPositions: 0,
  capped: false,
  makerShare: 0.1,
  makerHeavy: false,
  takerFeeRate: 0.0002,
  controlFeeBps: 2,
};
const fixture = {
  generatedAt: "2026-12-03T10:00:00.000Z",
  parameters: { days: 14, minTrades: 15, sims: 1000, seed: 1, maxTraders: 50 },
  period: { from: "2026-11-19T10:00:00.000Z", to: "2026-12-03T10:00:00.000Z", days: 14 },
  discovered: 2,
  marketMakers: [{ ...row, authority: "Maker1", makerShare: 0.8, makerHeavy: true }],
  historyTooLong: [],
  scored: 1,
  rpcHost: null,
  sims: 1000,
  seed: 1,
  minTrades: 15,
  caveat: "direction held fixed; tests entry timing, not market direction",
  rows: [row],
};

describe("handleLeaderboardRequest", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "edge-lb-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("serves the file with 200", async () => {
    const f = join(dir, "leaderboard.json");
    writeFileSync(f, JSON.stringify(fixture));
    const r = await handleLeaderboardRequest(f);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      available: true,
      generatedAt: fixture.generatedAt,
      source: "leaderboard.json",
    });
    if (r.body.available) {
      expect(r.body.rows).toHaveLength(1);
      expect(r.body.marketMakers).toHaveLength(1);
    }
  });

  it("returns 404 with the generate command when the file is missing", async () => {
    const r = await handleLeaderboardRequest(join(dir, "nope.json"));
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.body)).not.toContain(dir);
    expect(r.body).toMatchObject({
      available: false,
      reason: "No leaderboard file at nope.json.",
      command: "pnpm --filter @edge-desk/recorder leaderboard",
    });
  });

  it("returns 404 for corrupt or wrongly shaped files", async () => {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{not json");
    expect((await handleLeaderboardRequest(bad)).status).toBe(404);
    writeFileSync(bad, JSON.stringify({ rows: 1 }));
    expect((await handleLeaderboardRequest(bad)).status).toBe(404);
  });
});

describe("pickLeaderboardFile", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lb-pick-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("prefers the local file when it exists", () => {
    const local = join(dir, "local.json");
    writeFileSync(local, "{}");
    expect(pickLeaderboardFile(local, join(dir, "committed.json"))).toBe(local);
  });

  it("falls back to the committed copy when the local file is missing", () => {
    const committed = join(dir, "committed.json");
    expect(pickLeaderboardFile(join(dir, "missing.json"), committed)).toBe(committed);
  });
});

describe("committed leaderboard fixture", () => {
  it("is served as available", async () => {
    const file = fileURLToPath(
      new URL("../../../services/recorder/fixtures/leaderboard/leaderboard.json", import.meta.url),
    );
    const { status, body } = await handleLeaderboardRequest(file);
    expect(status).toBe(200);
    expect(body.available).toBe(true);
  });
});

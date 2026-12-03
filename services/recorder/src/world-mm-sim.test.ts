import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_QUOTE_PARAMS, parseLedger, type QuoteParams } from "@edge-desk/core";
import { describe, expect, it } from "vitest";
import { loadMarkets, loadPhoenix, PHOENIX_FILE } from "./world-calibration-lib.js";
import { buildMmSimReport, formatMmSim, mmSimEvents } from "./world-mm-sim.js";
import { type SimMarket, simulate } from "./world-mm-sim-lib.js";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/world-history");

// k = 0, no skew: our quotes are exactly fair ± 0.05, so every fill can be checked by hand.
const FLAT: QuoteParams = { ...DEFAULT_QUOTE_PARAMS, k: 0, floorHalfSpread: 0.05, skewFactor: 0 };
const row = (ts: number, worldYesBid: number, worldYesAsk: number, fair: number) => ({
  ts,
  worldYesBid,
  worldYesAsk,
  fair,
  sigmaAnnual: 0.5,
});
const HAND: SimMarket[] = [
  {
    ticker: "A",
    outcomeYes: true,
    closeTime: 1200,
    twapSec: 60,
    volumeUsd: 24, // 3 rows -> $8 per row -> $4 per side
    rows: [row(0, 0.4, 0.7, 0.5), row(600, 0.3, 0.44, 0.42), row(1199, 0.9, 0.99, 0.95)],
  },
  {
    ticker: "B",
    outcomeYes: false,
    closeTime: 1200,
    twapSec: 60,
    volumeUsd: 0,
    rows: [row(0, 0.2, 0.5, 0.3), row(600, 0.36, 0.6, 0.45), row(1199, 0.01, 0.1, 0.02)],
  },
];

describe("world-mm-sim on a hand-made 2-market fixture", () => {
  it("cross rule: fills on next-row crosses at our price, linked to the triggering row", () => {
    const r = simulate(HAND, "cross", FLAT);
    const [a, b] = r.markets;
    // A: bid 0.45 filled by next ask 0.44 (row 600); then ask 0.47 filled by next bid 0.90 (row 1199)
    expect(a?.fillList.map((f) => [f.ticker, f.ts, f.side, f.contracts, f.price])).toEqual([
      ["A", 600, "buy-yes", 10, 0.45],
      ["A", 1199, "sell-yes", 10, 0.47],
    ]);
    expect(a?.pnlUsd).toBeCloseTo(0.2, 10);
    expect(a?.markoutUsd).toBeCloseTo(10 * (0.42 - 0.45) + 10 * (0.47 - 0.95), 10);
    expect(a?.capitalUsd).toBeCloseTo(4.5, 10);
    // B: ask 0.35 filled by next bid 0.36; then bid 0.40 filled by next ask 0.10; settles NO
    expect(b?.fillList.map((f) => [f.ts, f.side, f.price])).toEqual([
      [600, "sell-yes", 0.35],
      [1199, "buy-yes", 0.4],
    ]);
    expect(b?.pnlUsd).toBeCloseTo(-0.5, 10);
    expect(b?.capitalUsd).toBeCloseTo(6.5, 10);
    expect(r.totals.pnlUsd).toBeCloseTo(-0.3, 10);
    expect(r.totals.fills).toBe(4);
    expect(r.totals.contracts).toBe(40);
    expect(r.totals.maxInventory).toBe(10);
    expect(r.totals.markoutUsd).toBeCloseTo(-9.9, 10);
    expect(r.totals.capitalUsd).toBeCloseTo(6.5, 10);
    expect(r.totals.avgSpreadOurs).toBeCloseTo(0.1, 10);
    expect(r.totals.avgSpreadWorld).toBeCloseTo((0.3 + 0.14 + 0.3 + 0.24) / 4, 10);
    expect(r.fillRuleLabel).toBe("cross only (conservative)");
  });

  it("volume rule: share of recorded volume where we beat World, whole contracts; no volume, no fills", () => {
    const r = simulate(HAND, "volume", FLAT);
    const [a, b] = r.markets;
    // row 0: bid 0.45 > 0.40 -> floor(4 / 0.55) = 7; ask 0.55 < 0.70 -> floor(4 / 0.55) = 7
    // row 600: bid 0.37 > 0.30 -> floor(4 / 0.63) = 6; ask 0.47 not below 0.44
    expect(a?.fillList.map((f) => [f.ts, f.side, f.contracts, f.price])).toEqual([
      [0, "buy-yes", 7, 0.45],
      [0, "sell-yes", 7, 0.55],
      [600, "buy-yes", 6, 0.37],
    ]);
    expect(a?.pnlUsd).toBeCloseTo(-7 * 0.45 + 7 * 0.55 - 6 * 0.37 + 6, 10);
    expect(a?.maxInventory).toBe(7);
    expect(a?.capitalUsd).toBeCloseTo(3.15, 10);
    expect(b?.fills).toBe(0);
    expect(b?.pnlUsd).toBe(0);
    expect(r.totals.pnlUsd).toBeCloseTo(4.48, 10);
    expect(r.totals.contracts).toBe(20);
    expect(r.totals.markoutUsd).toBeCloseTo(7 * (0.42 - 0.45) + 7 * (0.55 - 0.42) + 6 * (0.95 - 0.37), 10);
    expect(r.fillRuleLabel).toBe("volume share (assumption)");
  });

  it("never quotes inside the TWAP window", () => {
    const r = simulate(HAND, "cross", FLAT);
    expect(r.markets.every((m) => m.quotedRows === 2)).toBe(true);
  });
});

describe("world-mm-sim on the recorded fixtures", () => {
  const run = async () => {
    const markets = await loadMarkets(DIR);
    const phoenix = await loadPhoenix(join(DIR, PHOENIX_FILE));
    return buildMmSimReport(markets, phoenix);
  };

  it("is reproducible: two runs give identical output", async () => {
    const [x, y] = [await run(), await run()];
    expect(JSON.stringify(x)).toBe(JSON.stringify(y));
    expect(formatMmSim(x, true)).toBe(formatMmSim(y, true));
  });

  it("covers >= 24 markets, all quoted, labelled, with valid ledger events", async () => {
    const r = await run();
    expect(r.runs).toHaveLength(6);
    expect(r.label).toMatch(/^simulation, recorded World data, 36 markets, /);
    expect(r.marketsWithoutBasis).toEqual([]);
    for (const { result } of r.runs) {
      expect(result.totals.markets).toBeGreaterThanOrEqual(24);
      expect(result.markets.every((m) => m.quotedRows > 0)).toBe(true);
      expect(result.totals.maxInventory).toBeLessThanOrEqual(50);
      for (const m of result.markets) {
        for (const f of m.fillList) expect(f.ticker).toBe(m.ticker);
      }
    }
    const events = mmSimEvents(r, "2026-12-03T20:00:00.000Z");
    const parsed = parseLedger(events.map((e) => `${JSON.stringify(e)}\n`).join(""));
    expect(parsed.skipped).toEqual([]);
    expect(parsed.events.map((e) => (e.type === "world-mm-sim" ? e.fillRule : ""))).toEqual([
      "cross",
      "volume",
      "cross",
      "volume",
      "cross",
      "volume",
    ]);
  });
});

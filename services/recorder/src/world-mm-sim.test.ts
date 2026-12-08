import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_QUOTE_PARAMS, parseLedger, type QuoteParams } from "@edge-desk/core";
import { describe, expect, it } from "vitest";
import { loadMarkets, loadPhoenix, PHOENIX_FILE } from "./world-calibration-lib.js";
import { buildMmSimReport, formatMmSim, mmSimEvents } from "./world-mm-sim.js";
import { type SimMarket, simulate } from "./world-mm-sim-lib.js";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/world-history");

// k = 0, no skew: our quotes are exactly fair ± 0.05 (clamped to 0.99), so every fill can be checked by hand.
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
    volumeUsd: 40, // 5 rows -> $8 per row -> $4 per side at 100% capture
    rows: [
      row(0, 0.4, 0.7, 0.5), // ours 0.45/0.55
      row(300, 0.3, 0.44, 0.42), // ours 0.37/0.47
      row(600, 0.9, 0.99, 0.95), // ours 0.90/0.99
      row(900, 0.95, 0.99, 0.97), // ours 0.92/0.99
      row(1199, 0.8, 0.85, 0.99), // inside the TWAP window: ask 0.85 would cross our 0.92 bid
    ],
  },
  {
    ticker: "B",
    outcomeYes: false,
    closeTime: 1200,
    twapSec: 60,
    volumeUsd: 0,
    rows: [
      row(0, 0.2, 0.5, 0.3), // ours 0.25/0.35
      row(300, 0.36, 0.6, 0.45), // ours 0.40/0.50
      row(900, 0.01, 0.1, 0.02), // 600 s gap: ask 0.10 would cross our 0.40 bid
      row(1199, 0.01, 0.05, 0.01),
    ],
  },
];

describe("world-mm-sim on a hand-made 2-market fixture", () => {
  it("cross rule: next-row crosses at our price, linked to the row; window and gap fills skipped", () => {
    const r = simulate(HAND, "cross", FLAT);
    const [a, b] = r.markets;
    expect(a?.fillList.map((f) => [f.ticker, f.ts, f.side, f.contracts, f.price])).toEqual([
      ["A", 300, "buy-yes", 10, 0.45],
      ["A", 600, "sell-yes", 10, 0.47],
    ]);
    expect(a?.skippedInWindow).toBe(1);
    expect(a?.pnlUsd).toBeCloseTo(0.2, 10);
    expect(a?.spreadCaptureUsd).toBeCloseTo(10 * (0.5 - 0.45) + 10 * (0.47 - 0.42), 10);
    expect(a?.inventoryPnlUsd).toBeCloseTo(0.2 - 1, 10);
    expect(a?.markoutUsd).toBeCloseTo(10 * (0.42 - 0.45) + 10 * (0.47 - 0.95), 10);
    expect(a?.peakSettlementLossUsd).toBeCloseTo(4.5, 10);
    // row 300 with 10 long: 10 x 0.42 at fair + 10 x 0.37 bid + 10 x (1 - 0.47) ask
    expect(a?.restingCollateralUsd).toBeCloseTo(4.2 + 3.7 + 5.3, 10);
    expect(b?.fillList.map((f) => [f.ts, f.side, f.price])).toEqual([[300, "sell-yes", 0.35]]);
    expect(b?.skippedGap).toBe(1);
    expect(b?.endInventory).toBe(-10);
    expect(b?.pnlUsd).toBeCloseTo(3.5, 10);
    expect(b?.peakSettlementLossUsd).toBeCloseTo(6.5, 10);
    const t = r.totals;
    expect(t.pnlUsd).toBeCloseTo(3.7, 10);
    expect(t.spreadCaptureUsd + t.inventoryPnlUsd).toBeCloseTo(t.pnlUsd, 10);
    expect(t.fills).toBe(3);
    expect(t.contracts).toBe(30);
    expect(t.endInventorySum).toBe(-10);
    expect(t.endInventoryAbsSum).toBe(10);
    expect(t.skippedInWindow).toBe(1);
    expect(t.skippedGap).toBe(1);
    expect(t.peakSettlementLossUsd).toBeCloseTo(6.5, 10);
    expect(t.avgSpreadWorld).toBeCloseTo((0.3 + 0.14 + 0.09 + 0.04 + 0.3 + 0.24 + 0.09) / 7, 10);
    expect(r.fillRuleLabel).toBe("cross only (conservative)");
    expect(r.captureShare).toBeNull();
  });

  it("volume rule: capture share of recorded volume where we beat World, whole contracts", () => {
    const full = simulate(HAND, "volume", FLAT, 1);
    // row 0: bid 0.45 > 0.40 -> floor(4 / 0.55) = 7; ask 0.55 < 0.70 -> floor(4 / 0.55) = 7
    // row 300: bid 0.37 > 0.30 -> floor(4 / 0.63) = 6; rows 600/900 not strictly better
    expect(full.markets[0]?.fillList.map((f) => [f.ts, f.side, f.contracts, f.price])).toEqual([
      [0, "buy-yes", 7, 0.45],
      [0, "sell-yes", 7, 0.55],
      [300, "buy-yes", 6, 0.37],
    ]);
    expect(full.totals.pnlUsd).toBeCloseTo(-7 * 0.45 + 7 * 0.55 - 6 * 0.37 + 6, 10);
    expect(full.totals.contracts).toBe(20);
    expect(full.markets[1]?.fills).toBe(0); // no recorded volume, no volume fills
    expect(full.fillRuleLabel).toBe("volume share 100%, upper bound (assumption)");
    const half = simulate(HAND, "volume", FLAT, 0.5);
    // $2 per side: floor(2 / 0.55) = 3 each at row 0, floor(2 / 0.63) = 3 at row 300
    expect(half.markets[0]?.fillList.map((f) => f.contracts)).toEqual([3, 3, 3]);
    expect(half.totals.pnlUsd).toBeCloseTo(-3 * 0.45 + 3 * 0.55 - 3 * 0.37 + 3, 10);
    expect(half.fillRuleLabel).toBe("volume share 50% (assumption)");
    expect(() => simulate(HAND, "volume", FLAT, 0)).toThrow(RangeError);
  });

  it("never quotes inside the TWAP window", () => {
    const r = simulate(HAND, "cross", FLAT);
    expect(r.markets.map((m) => m.quotedRows)).toEqual([4, 3]);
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

  it("covers >= 24 markets, all quoted, labelled, no window fills, valid ledger events", async () => {
    const r = await run();
    const closeOf = new Map((await loadMarkets(DIR)).map((m) => [m.ticker, m.market.closeTime]));
    expect(r.runs).toHaveLength(12);
    expect(r.label).toMatch(/^simulation, recorded World data, 625 markets, /);
    expect(r.marketsWithoutBasis).toEqual([]);
    expect(r.recordedFrom).toBe("2026-12-03T18:46:18Z");
    for (const { result } of r.runs) {
      expect(result.totals.markets).toBeGreaterThanOrEqual(24);
      expect(result.markets.every((m) => m.quotedRows > 0)).toBe(true);
      expect(result.totals.maxInventory).toBeLessThanOrEqual(50);
      expect(result.totals.spreadCaptureUsd + result.totals.inventoryPnlUsd).toBeCloseTo(
        result.totals.pnlUsd,
        8,
      );
      for (const m of result.markets) {
        for (const f of m.fillList) {
          expect(f.ticker).toBe(m.ticker);
          // no fill from a row inside the 60 s TWAP window
          expect((closeOf.get(m.ticker) as number) - f.ts).toBeGreaterThan(60);
        }
      }
    }
    const cross = r.runs.find((x) => x.spreadMultiplier === 1 && x.result.fillRule === "cross");
    expect(cross?.result.totals.skippedInWindow).toBeGreaterThan(0);
    const events = mmSimEvents(r, "2026-12-03T20:00:00.000Z");
    const parsed = parseLedger(events.map((e) => `${JSON.stringify(e)}\n`).join(""));
    expect(parsed.skipped).toEqual([]);
    expect(parsed.events.map((e) => (e.type === "world-mm-sim" ? e.captureShare : "x"))).toEqual([
      null,
      0.25,
      0.5,
      1,
      null,
      0.25,
      0.5,
      1,
      null,
      0.25,
      0.5,
      1,
    ]);
  });

  it("a missing read_at gives null recording times, still a valid event", async () => {
    const markets = (await loadMarkets(DIR)).map(({ read_at: _drop, ...m }) => m);
    const r = buildMmSimReport(markets, await loadPhoenix(join(DIR, PHOENIX_FILE)));
    expect(r.recordedFrom).toBeNull();
    expect(() => mmSimEvents(r, "2026-12-03T20:00:00.000Z")).not.toThrow();
  });
});

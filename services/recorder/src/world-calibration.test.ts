import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { scoreWorldCalibration } from "@edge-desk/core";
import { describe, expect, it } from "vitest";
import { formatWorldCalibration } from "./world-calibration.js";
import { buildRows, loadMarkets, loadPhoenix, openBases, PHOENIX_FILE } from "./world-calibration-lib.js";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/world-history");

async function run(): Promise<string> {
  const markets = await loadMarkets(DIR);
  const phoenix = await loadPhoenix(join(DIR, PHOENIX_FILE));
  const report = scoreWorldCalibration(buildRows(markets, phoenix.candles));
  return `${JSON.stringify(report)}\n${formatWorldCalibration(report, phoenix)}`;
}

describe("world-calibration on the saved fixtures", () => {
  it("is reproducible: two runs give identical output", async () => {
    expect(await run()).toBe(await run());
  });

  it("pins the published headline (basis=open, no look-ahead beyond 1 s)", async () => {
    const markets = await loadMarkets(DIR);
    const phoenix = await loadPhoenix(join(DIR, PHOENIX_FILE));
    const bases = openBases(markets, phoenix.candles);
    const r = scoreWorldCalibration(buildRows(markets, phoenix.candles, (m) => bases.get(m.ticker)));
    expect(r.rowsScored).toBe(7488);
    expect(r.all.brierModel).toBeCloseTo(0.1482, 4);
    expect(r.all.brierWorld).toBeCloseTo(0.145, 4);
  });

  it("rejects a market whose result is neither yes nor no", async () => {
    const [m] = await loadMarkets(DIR);
    const phoenix = await loadPhoenix(join(DIR, PHOENIX_FILE));
    const bad = { ...m, market: { ...m.market, result: "void" } };
    expect(() => buildRows([bad], phoenix.candles)).toThrow(/unsupported result/);
  });

  it("scores all 625 markets and labels the sample", async () => {
    const markets = await loadMarkets(DIR);
    const phoenix = await loadPhoenix(join(DIR, PHOENIX_FILE));
    const r = scoreWorldCalibration(buildRows(markets, phoenix.candles));
    expect(markets).toHaveLength(625);
    expect(r.markets).toBe(625);
    expect(r.smallSample).toBe(false);
    expect(r.label).toMatch(/^recorded World quotes, 625 markets, 2026-11-08 to 2026-12-08$/);
    expect(r.rowsScored + r.rowsSkipped.missingQuote + r.rowsSkipped.missingModel).toBe(r.rowsTotal);
    expect(r.all.bucketsModel).toHaveLength(10);
  });

  it("skips rows at or after close and counts candle gaps", async () => {
    const markets = await loadMarkets(DIR);
    const phoenix = await loadPhoenix(join(DIR, PHOENIX_FILE));
    const rows = buildRows(markets, phoenix.candles);
    expect(
      rows.every((r) => r.ts < (markets.find((m) => m.ticker === r.ticker)?.market.closeTime ?? 0)),
    ).toBe(true);
    const gappy = buildRows(
      markets,
      phoenix.candles.filter((c) => c.t % 3_600_000 !== 0),
    );
    expect(scoreWorldCalibration(gappy).rowsSkipped.missingModel).toBeGreaterThan(0);
  });

  it("open basis: one value per market, and removing it changes the model", async () => {
    const markets = await loadMarkets(DIR);
    const phoenix = await loadPhoenix(join(DIR, PHOENIX_FILE));
    const bases = openBases(markets, phoenix.candles);
    expect(bases.size).toBe(625);
    const plain = buildRows(markets, phoenix.candles);
    const adj = buildRows(markets, phoenix.candles, (m) => bases.get(m.ticker));
    expect(adj).toHaveLength(plain.length);
    const first = markets[0];
    // Phoenix runs above Chainlink, so adjusting lowers YES while the spot is above the open.
    const meanYes = (rs: typeof plain) => rs.reduce((a, r) => a + (r.modelYes ?? 0), 0) / rs.length;
    expect(meanYes(adj)).toBeLessThan(meanYes(plain));
    expect(first && bases.get(first.ticker)).toBeGreaterThan(0);
    // unknown basis for a market means no model for its rows
    expect(buildRows(markets, phoenix.candles, () => undefined).every((r) => r.modelYes === null)).toBe(true);
  });
});

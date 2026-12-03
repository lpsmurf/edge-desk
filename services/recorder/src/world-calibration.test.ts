import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { scoreWorldCalibration } from "@edge-desk/core";
import { describe, expect, it } from "vitest";
import { formatWorldCalibration } from "./world-calibration.js";
import { buildRows, loadMarkets, loadPhoenix, PHOENIX_FILE } from "./world-calibration-lib.js";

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

  it("scores all 36 markets and labels the sample", async () => {
    const markets = await loadMarkets(DIR);
    const phoenix = await loadPhoenix(join(DIR, PHOENIX_FILE));
    const r = scoreWorldCalibration(buildRows(markets, phoenix.candles));
    expect(markets).toHaveLength(36);
    expect(r.markets).toBe(36);
    expect(r.smallSample).toBe(false);
    expect(r.label).toMatch(/^recorded World quotes, 36 markets, 2026-12-0\d to 2026-12-0\d$/);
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
});

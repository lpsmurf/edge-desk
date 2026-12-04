import { describe, expect, it } from "vitest";
import {
  basisStats,
  leaveOneOutMeans,
  openBasisUsd,
  scoreWorldCalibration,
  type WorldCalibrationRow,
} from "./world-calibration.js";

const row = (over: Partial<WorldCalibrationRow>): WorldCalibrationRow => ({
  ticker: "A",
  ts: 1000,
  worldMid: 0.5,
  modelYes: 0.5,
  wide: false,
  outcomeUp: true,
  ...over,
});

describe("scoreWorldCalibration", () => {
  const rows = [
    row({ ts: 0, modelYes: 0.8, worldMid: 0.6 }),
    row({ ts: 300, modelYes: 0.9, worldMid: 0.7 }),
    row({ ts: 600, modelYes: 1, worldMid: 0.9 }),
    row({ ticker: "B", ts: 0, modelYes: 0.2, worldMid: 0.4, outcomeUp: false }),
    row({ ticker: "B", ts: 300, modelYes: 0.1, worldMid: 0.3, outcomeUp: false, wide: true }),
    row({ ticker: "B", ts: 600, modelYes: null, worldMid: 0.5, outcomeUp: false }),
    row({ ticker: "B", ts: 900, modelYes: 0.1, worldMid: null, outcomeUp: false }),
  ];
  const rep = scoreWorldCalibration(rows);

  it("computes Brier by hand", () => {
    // model: .04 + .01 + 0 + .04 + .01 = .10 / 5 ; world: .16 + .09 + .01 + .16 + .09 = .51 / 5
    expect(rep.all.rows).toBe(5);
    expect(rep.all.brierModel).toBeCloseTo(0.02, 12);
    expect(rep.all.brierWorld).toBeCloseTo(0.102, 12);
    // non-wide drops B@300: model .09/4, world .42/4
    expect(rep.nonWide.rows).toBe(4);
    expect(rep.nonWide.brierModel).toBeCloseTo(0.0225, 12);
    expect(rep.nonWide.brierWorld).toBeCloseTo(0.105, 12);
  });

  it("counts skipped rows and markets", () => {
    expect(rep.rowsTotal).toBe(7);
    expect(rep.rowsSkipped).toEqual({ missingQuote: 1, missingModel: 1 });
    expect(rep.markets).toBe(2);
    expect(rep.label).toBe("recorded World quotes, 2 markets, 1970-01-01");
    expect(rep.smallSample).toBe(true);
    expect(rep.sampleNote).toBe("small sample, no claim");
  });

  it("fills 10 buckets with count, mean predicted and hit rate", () => {
    const m = rep.all.bucketsModel;
    expect(m).toHaveLength(10);
    expect(m[9]).toMatchObject({ count: 2, meanP: 0.95, realizedRate: 1 }); // 0.9 and 1
    expect(m[1]).toMatchObject({ count: 1, meanP: 0.1, realizedRate: 0 });
    expect(m[2]).toMatchObject({ count: 1, meanP: 0.2, realizedRate: 0 });
    const w = rep.all.bucketsWorld;
    expect(w[6]).toMatchObject({ count: 1, meanP: 0.6, realizedRate: 1 });
    expect(w[3]).toMatchObject({ count: 1, meanP: 0.3, realizedRate: 0 });
  });

  it("CLV: later mid moving toward the model counts as toward", () => {
    // A@0: model .8 mid .6 gap .2; next .7 (+.1 toward). last .9 (+.3 toward).
    // A@300: gap .2; next .9 (+.2), last .9 (+.2). A@600: gap .1, no later row.
    // B@0: model .2 mid .4; next .3 (+.1 toward, mid falls toward model). last row with quote = B@600 mid .5 (-.1 away).
    // B@300: gap .2 (.1 vs .3); next row has mid .5 but no model needed: move up from .3 = away (-.2); last .5 away.
    expect(rep.all.clvNextRow).toMatchObject({ n: 4, toward: 3, away: 1, flat: 0 });
    expect(rep.all.clvNextRow.shareToward).toBe(0.75);
    expect(rep.all.clvNextRow.meanMove).toBeCloseTo(0.05, 12);
    // last-row moves: +.3, +.2, B@0 -.1, B@300 -.2
    expect(rep.all.clvLastRow).toMatchObject({ n: 4, toward: 2, away: 2 });
    expect(rep.all.clvLastRow.meanMove).toBeCloseTo(0.05, 12);
    expect(rep.nonWide.clvNextRow.n).toBe(3); // origin B@300 is wide
  });

  it("returns nulls for an empty subset", () => {
    const e = scoreWorldCalibration([]);
    expect(e.all.brierModel).toBeNull();
    expect(e.all.clvNextRow.shareToward).toBeNull();
    expect(e.label).toBe("recorded World quotes, 0 markets, no data");
  });

  it("drops the small-sample label at 30 markets", () => {
    const many = Array.from({ length: 30 }, (_, i) => row({ ticker: `M${i}` }));
    const r = scoreWorldCalibration(many);
    expect(r.smallSample).toBe(false);
    expect(r.sampleNote).toContain("no significance is claimed");
  });
});

describe("basis helpers", () => {
  it("open basis is Phoenix minus World", () => {
    expect(openBasisUsd(54_060, 53_984)).toBe(76);
  });
  it("stats by hand", () => {
    const s = basisStats([70, 80, 90]);
    expect(s).toEqual({ n: 3, mean: 80, sd: 10, min: 70, max: 90 });
    expect(() => basisStats([])).toThrow(RangeError);
  });
  it("leave-one-out excludes the held-out value", () => {
    expect(leaveOneOutMeans([10, 20, 60])).toEqual([40, 35, 15]);
    expect(() => leaveOneOutMeans([1])).toThrow(RangeError);
  });
  it("label names the basis method", () => {
    expect(scoreWorldCalibration([], "open").label).toBe(
      "recorded World quotes, 0 markets, no data; basis open",
    );
  });
});

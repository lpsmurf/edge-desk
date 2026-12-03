import { describe, expect, it } from "vitest";
import { BRIER_BASELINE, brier, calibrationTable, logLoss, type ScoredPoint } from "./calibration.js";

const pts: ScoredPoint[] = [
  { pYes: 0.8, outcomeUp: true },
  { pYes: 0.3, outcomeUp: false },
  { pYes: 0.6, outcomeUp: false },
  { pYes: 1.0, outcomeUp: true },
];

describe("brier", () => {
  it("matches hand value", () => {
    // (0.2² + 0.3² + 0.6² + 0²) / 4 = (0.04 + 0.09 + 0.36) / 4 = 0.1225
    expect(brier(pts)).toBeCloseTo(0.1225, 12);
  });
  it("always 0.5 gives the 0.25 baseline", () => {
    const half = [true, false, false, true, true].map((outcomeUp) => ({ pYes: 0.5, outcomeUp }));
    expect(brier(half)).toBe(0.25);
    expect(BRIER_BASELINE).toBe(0.25);
  });
  it("perfect and perfectly wrong", () => {
    expect(brier([{ pYes: 1, outcomeUp: true }])).toBe(0);
    expect(brier([{ pYes: 0, outcomeUp: true }])).toBe(1);
  });
  it("throws on empty input or p outside [0, 1]", () => {
    expect(() => brier([])).toThrow(RangeError);
    expect(() => brier([{ pYes: 1.1, outcomeUp: true }])).toThrow(RangeError);
    expect(() => brier([{ pYes: Number.NaN, outcomeUp: true }])).toThrow(RangeError);
  });
});

describe("logLoss", () => {
  it("matches hand value with clamping of p = 1", () => {
    const expected = -(Math.log(0.8) + Math.log(0.7) + Math.log(0.4) + Math.log(1 - 1e-6)) / 4;
    expect(logLoss(pts)).toBeCloseTo(expected, 12);
    expect(expected).toBeCloseTo(0.374, 4); // (0.22314 + 0.35667 + 0.91629 + 0.000001) / 4 = 0.37403
  });
  it("always 0.5 gives ln 2", () => {
    expect(logLoss([{ pYes: 0.5, outcomeUp: false }])).toBeCloseTo(Math.LN2, 15);
  });
  it("a confident miss is large but finite", () => {
    expect(logLoss([{ pYes: 0, outcomeUp: true }])).toBeCloseTo(-Math.log(1e-6), 9);
    expect(logLoss([{ pYes: 0, outcomeUp: true }], 0.01)).toBeCloseTo(-Math.log(0.01), 12);
  });
  it("validates", () => {
    expect(() => logLoss([])).toThrow(RangeError);
    expect(() => logLoss(pts, 0)).toThrow(RangeError);
  });
});

describe("calibrationTable", () => {
  it("returns ten buckets with hand-computed rows", () => {
    const rows = calibrationTable([
      ...pts,
      { pYes: 0.35, outcomeUp: true },
      { pYes: 0.05, outcomeUp: false },
    ]);
    expect(rows).toHaveLength(10);
    expect(rows[0]).toEqual({ lo: 0, hi: 0.1, count: 1, meanP: 0.05, realizedRate: 0 });
    expect(rows[1]).toEqual({ lo: 0.1, hi: 0.2, count: 0, meanP: null, realizedRate: null });
    const r3 = rows[3];
    expect(r3?.count).toBe(2);
    expect(r3?.meanP).toBeCloseTo(0.325, 12);
    expect(r3?.realizedRate).toBe(0.5);
    expect(rows[6]).toMatchObject({ count: 1, meanP: 0.6, realizedRate: 0 });
    expect(rows[8]).toMatchObject({ count: 1, meanP: 0.8, realizedRate: 1 });
    // p = 1 belongs to the last bucket [0.9, 1]
    expect(rows[9]).toMatchObject({ lo: 0.9, hi: 1, count: 1, meanP: 1, realizedRate: 1 });
    expect(rows.reduce((s, r) => s + r.count, 0)).toBe(6);
  });
  it("puts bucket edges in the upper bucket despite float rounding", () => {
    for (let i = 0; i < 10; i++) {
      const p = i / 10;
      const rows = calibrationTable([{ pYes: p, outcomeUp: true }]);
      expect(rows.findIndex((r) => r.count === 1)).toBe(i);
    }
    const rows = calibrationTable([{ pYes: 0.7, outcomeUp: true }]); // 0.7 * 10 = 7.000000000000001
    expect(rows[7]?.count).toBe(1);
  });
  it("supports other widths and empty input", () => {
    expect(calibrationTable([], 0.2).map((r) => r.count)).toEqual([0, 0, 0, 0, 0]);
    expect(() => calibrationTable([], 0.3)).toThrow(RangeError);
    expect(() => calibrationTable([], 0)).toThrow(RangeError);
  });
});

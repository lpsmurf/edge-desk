import { describe, expect, it } from "vitest";
import { normCdf } from "./normal.js";

// Reference values from 0.5·erfc(−x/√2) (Python math.erfc, double precision).
const known: Array<[number, number]> = [
  [0, 0.5],
  [1, 0.8413447460685429],
  [-1, 0.15865525393145705],
  [1.96, 0.9750021048517795],
  [-1.96, 0.02499789514822043],
  [3, 0.9986501019683699],
  [-3, 0.0013498980316300957],
  [6, 0.9999999990134123],
  [-6, 9.865876450377014e-10],
  [-7.5, 3.1908916729109203e-14],
];

describe("normCdf", () => {
  it.each(known)("Φ(%d) matches reference to 1e-7", (x, want) => {
    expect(Math.abs(normCdf(x) - want)).toBeLessThanOrEqual(1e-7);
  });
  it("keeps relative precision in the lower tail", () => {
    expect(normCdf(-6) / 9.865876450377014e-10).toBeCloseTo(1, 6);
  });
  it("is symmetric: Φ(−x) = 1 − Φ(x)", () => {
    for (const x of [0.1, 0.7, 1.5, 2.3, 4]) {
      expect(normCdf(-x) + normCdf(x)).toBeCloseTo(1, 12);
    }
  });
  it("saturates in the far tails", () => {
    expect(normCdf(50)).toBe(1);
    expect(normCdf(-50)).toBe(0);
    expect(normCdf(Number.POSITIVE_INFINITY)).toBe(1);
    expect(normCdf(Number.NEGATIVE_INFINITY)).toBe(0);
  });
  it("rejects NaN", () => {
    expect(() => normCdf(Number.NaN)).toThrow(RangeError);
  });
});

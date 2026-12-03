import { describe, expect, it } from "vitest";
import { LONG_VOL_WINDOW_HOURS, longWindowVolAnnualized, realizedVolAnnualized } from "./volatility.js";

describe("realizedVolAnnualized", () => {
  // closes 100,101,100: returns r1=ln(1.01), r2=ln(100/101)=-r1; mean 0
  // sample var = 2*r1^2/(2-1) = 2*r1^2; sd = r1*sqrt(2)
  const r1 = Math.log(1.01);
  const expected = r1 * Math.SQRT2 * Math.sqrt(525_600 / 1);

  it("matches the hand-computed value (1-minute bars)", () => {
    expect(realizedVolAnnualized([100, 101, 100], 1, 0)).toBeCloseTo(expected, 9);
    expect(expected).toBeCloseTo(10.2019, 3); // 0.00995033 * 1.41421 * 725.0
  });
  it("scales with bar length", () => {
    expect(realizedVolAnnualized([100, 101, 100], 5, 0)).toBeCloseTo(expected / Math.sqrt(5), 9);
  });
  it("applies the floor, default 0.10", () => {
    const flat = [100, 100.0001, 100, 100.0001];
    expect(realizedVolAnnualized(flat, 60)).toBe(0.1);
    expect(realizedVolAnnualized(flat, 60, 0.25)).toBe(0.25);
  });
  it("constant prices give the floor", () => {
    expect(realizedVolAnnualized([5, 5, 5], 1)).toBe(0.1);
  });
  it("throws with fewer than 3 closes", () => {
    expect(() => realizedVolAnnualized([100, 101], 1)).toThrow();
  });
  it("throws on non-positive closes", () => {
    expect(() => realizedVolAnnualized([100, 0, 100], 1)).toThrow();
  });
});

describe("longWindowVolAnnualized", () => {
  it("uses the last 337 hourly closes and annualises per hour", () => {
    const closes = Array.from({ length: 400 }, (_, i) => 100 * (i % 2 === 0 ? 1 : 1.01));
    const r = longWindowVolAnnualized(closes, 0);
    expect(r.bars).toBe(LONG_VOL_WINDOW_HOURS + 1);
    expect(r.sigmaAnnual).toBeCloseTo(realizedVolAnnualized(closes.slice(-337), 60, 0), 12);
    expect(r.window).toContain("14 d");
  });
  it("refuses a window shorter than 14 days", () => {
    expect(() => longWindowVolAnnualized(Array(336).fill(100))).toThrow(/14-day/);
  });
});

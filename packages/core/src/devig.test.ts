import { describe, expect, it } from "vitest";
import { clvPct, clvPoints, decimalToImplied, devigProportional, devigTwoWay } from "./devig.js";

describe("devig (ported from polysharp)", () => {
  it("decimalToImplied basic", () => {
    expect(decimalToImplied(2)).toBeCloseTo(0.5, 9);
    expect(() => decimalToImplied(1)).toThrow();
  });
  it("devigTwoWay removes overround", () => {
    expect(devigTwoWay(1.909, 1.909)).toBeCloseTo(0.5, 3);
  });
  it("devigTwoWay favors the shorter price", () => {
    const p = devigTwoWay(1.4, 3);
    expect(p).toBeGreaterThan(0.5);
    expect(p).toBeLessThan(1);
  });
  it("devigProportional sums to 1", () => {
    const sum = devigProportional([2.1, 3.4, 3.9]).reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1, 12);
  });
  it("clvPct sign and zero close", () => {
    expect(clvPct(0.5, 0.6)).toBeGreaterThan(0);
    expect(clvPct(0.6, 0.5)).toBeLessThan(0);
    expect(clvPct(0.5, 0)).toBe(0);
  });
  it("clvPoints is close minus entry", () => {
    expect(clvPoints(0.5, 0.6)).toBeCloseTo(0.1, 12);
    expect(clvPoints(0.6, 0.5)).toBeCloseTo(-0.1, 12);
  });
});

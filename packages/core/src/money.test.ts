import { describe, expect, it } from "vitest";
import { toProbability, worldPriceToUsd } from "./money.js";

describe("toProbability", () => {
  it("clamps into [0, 1]", () => {
    expect(toProbability(-0.2)).toBe(0);
    expect(toProbability(1.3)).toBe(1);
    expect(toProbability(0.42)).toBe(0.42);
  });
  it("rejects NaN", () => {
    expect(() => toProbability(Number.NaN)).toThrow(RangeError);
  });
});

describe("worldPriceToUsd", () => {
  it("matches the docs example", () => {
    expect(worldPriceToUsd("6762362460458000")).toBeCloseTo(67623.62, 2);
  });
});

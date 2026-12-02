import { describe, expect, it } from "vitest";
import { feeBreakdown, PHOENIX_TAKER_FEE, phoenixTakerFeeUsd, worldPlatformFeePerContract } from "./fees.js";

describe("worldPlatformFeePerContract", () => {
  it("is k·p·(1−p)", () => {
    expect(worldPlatformFeePerContract(0.5, 100)).toBeCloseTo(0.025, 15);
    expect(worldPlatformFeePerContract(0.2, 50)).toBeCloseTo(0.05 * 0.2 * 0.8, 15);
  });
  it("is 0 at p = 0 and p = 1", () => {
    expect(worldPlatformFeePerContract(0, 999)).toBe(0);
    expect(worldPlatformFeePerContract(1, 999)).toBe(0);
  });
  it("accepts scale bounds 0 and 999", () => {
    expect(worldPlatformFeePerContract(0.5, 0)).toBe(0);
    expect(worldPlatformFeePerContract(0.5, 999)).toBeCloseTo(0.24975, 15);
  });
  it("rejects bad scale and price", () => {
    expect(() => worldPlatformFeePerContract(0.5, -1)).toThrow(RangeError);
    expect(() => worldPlatformFeePerContract(0.5, 1000)).toThrow(RangeError);
    expect(() => worldPlatformFeePerContract(0.5, 10.5)).toThrow(RangeError);
    expect(() => worldPlatformFeePerContract(-0.01, 10)).toThrow(RangeError);
    expect(() => worldPlatformFeePerContract(1.01, 10)).toThrow(RangeError);
    expect(() => worldPlatformFeePerContract(Number.NaN, 10)).toThrow(RangeError);
  });
});

describe("feeBreakdown", () => {
  it("flags the protocol fee as unverified when not given", () => {
    const f = feeBreakdown({ price: 0.4, platformFeeScale: 20 });
    expect(f.worldProtocol).toBe(0);
    expect(f.unverified).toEqual(["worldProtocol"]);
    expect(f.slippage).toBe(0);
    expect(f.worldPlatform).toBeCloseTo(0.02 * 0.4 * 0.6, 15);
    expect(f.total).toBe(f.worldPlatform);
  });
  it("sums all components when the protocol fee is known", () => {
    const f = feeBreakdown({
      price: 0.6,
      platformFeeScale: 20,
      protocolFeePerContract: 0.001,
      slippagePerContract: 0.002,
    });
    expect(f.unverified).toEqual([]);
    expect(f.total).toBeCloseTo(0.001 + 0.02 * 0.6 * 0.4 + 0.002, 15);
  });
  it("treats an explicit 0 protocol fee as verified", () => {
    expect(feeBreakdown({ price: 0.5, platformFeeScale: 0, protocolFeePerContract: 0 }).unverified).toEqual(
      [],
    );
  });
  it("rejects negative or non-finite components", () => {
    expect(() => feeBreakdown({ price: 0.5, platformFeeScale: 0, protocolFeePerContract: -0.1 })).toThrow(
      RangeError,
    );
    expect(() =>
      feeBreakdown({ price: 0.5, platformFeeScale: 0, slippagePerContract: Number.POSITIVE_INFINITY }),
    ).toThrow(RangeError);
  });
});

describe("phoenixTakerFeeUsd", () => {
  it("is 3.5 bps of notional", () => {
    expect(PHOENIX_TAKER_FEE).toBe(0.00035);
    expect(phoenixTakerFeeUsd(10_000)).toBeCloseTo(3.5, 12);
  });
  it("adds the builder fee in bps", () => {
    expect(phoenixTakerFeeUsd(10_000, 2)).toBeCloseTo(5.5, 12);
  });
  it("rejects negative inputs", () => {
    expect(() => phoenixTakerFeeUsd(-1)).toThrow(RangeError);
    expect(() => phoenixTakerFeeUsd(100, -1)).toThrow(RangeError);
  });
});

import { describe, expect, it } from "vitest";
import { binaryDelta, floorToLot, hedgeForPosition } from "./hedge.js";
import { fairYes, SECONDS_PER_YEAR } from "./updown.js";

/** Small seeded PRNG (mulberry32) so the random cases are reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const base = {
  outcome: "YES" as const,
  contracts: 100,
  S: 150,
  lotSize: 0.01,
  minSize: 0.01,
  tauSec: 1800,
  relGap: 0.01,
  stakeUsd: 50,
};

describe("binaryDelta", () => {
  it("equals φ(d)/(S·sd) with d from fairYes", () => {
    const input = { S: 150, K: 150, tauSec: 1800, sigmaAnnual: 0.5 };
    const r = binaryDelta(input);
    const sd = 0.5 * Math.sqrt((1800 - 60 + 20) / SECONDS_PER_YEAR);
    const d = -sd / 2;
    expect(r.sd).toBeCloseTo(sd, 15);
    expect(r.d).toBeCloseTo(d, 12);
    expect(r.delta).toBeCloseTo(Math.exp((-d * d) / 2) / Math.sqrt(2 * Math.PI) / (150 * sd), 12);
    expect(r.pYes).toBe(fairYes(input).pYes);
  });

  it("uses S + basis as the reference price", () => {
    const r = binaryDelta({ S: 150, K: 151, tauSec: 1800, sigmaAnnual: 0.5, basis: 1 });
    expect(r.delta).toBeCloseTo(Math.exp((-r.d * r.d) / 2) / Math.sqrt(2 * Math.PI) / (151 * r.sd), 12);
  });

  it("takes sd from fairYes without squaring and rooting", () => {
    const input = { S: 150, K: 149, tauSec: 900, sigmaAnnual: 1e-160 };
    // σ² underflows to 0 here; fairYes keeps sd = σ·√t, and so must the delta.
    const r = binaryDelta({ ...input, S: 150, K: 150 });
    expect(r.sd).toBe(fairYes({ ...input, S: 150, K: 150 }).sd);
    expect(r.sd).toBeGreaterThan(0);
  });

  it("is 0 in the zero-variance case", () => {
    expect(binaryDelta({ S: 150, K: 150, tauSec: 0, sigmaAnnual: 0.5 }).delta).toBe(0);
    expect(binaryDelta({ S: 150, K: 150, tauSec: 600, sigmaAnnual: 0 }).delta).toBe(0);
  });

  it("matches a central finite difference within 0.5% for 20 seeded random cases (SC-001)", () => {
    const rand = mulberry32(20261202);
    for (let i = 0; i < 20; i++) {
      const S = 10 + rand() * 100_000;
      const tauSec = 300 + rand() * 3300;
      const sigmaAnnual = 0.2 + rand() * 0.8;
      const sd = sigmaAnnual * Math.sqrt((tauSec - 60 + 20) / SECONDS_PER_YEAR);
      // Open price within ±2 sd of S so P is not pinned at 0 or 1.
      const K = S * Math.exp((rand() * 4 - 2) * sd);
      const contracts = 50 + rand() * 950;
      const { delta } = binaryDelta({ S, K, tauSec, sigmaAnnual });
      const h = S * 1e-6;
      const fd =
        (fairYes({ S: S + h, K, tauSec, sigmaAnnual }).pYes -
          fairYes({ S: S - h, K, tauSec, sigmaAnnual }).pYes) /
        (2 * h);
      const hedge = hedgeForPosition({
        ...base,
        contracts,
        delta,
        S,
        lotSize: 1e-9,
        minSize: 0,
        stakeUsd: 1e12,
      });
      const expected = contracts * fd;
      expect(Math.abs(hedge.baseUnits - expected) / expected).toBeLessThan(0.005);
    }
  });
});

describe("hedgeForPosition", () => {
  it("spec scenario 1: 100 YES at S = K, 30 min, σ = 50% → short 100·φ(d)/(S·sd), stable", () => {
    const S = 150;
    const { delta, d, sd } = binaryDelta({ S, K: S, tauSec: 1800, sigmaAnnual: 0.5 });
    const raw = (100 * Math.exp((-d * d) / 2)) / Math.sqrt(2 * Math.PI) / (S * sd);
    const r = hedgeForPosition({ ...base, delta, S, relGap: 0, lotSize: 0.0001, minSize: 0.0001 });
    expect(r.side).toBe("short");
    expect(r.baseUnits).toBeLessThanOrEqual(raw);
    expect(raw - r.baseUnits).toBeLessThan(0.0001);
    expect(r.notionalUsd).toBeCloseTo(r.baseUnits * S, 9);
    expect(r.feeUsd).toBeCloseTo(r.notionalUsd * 0.00035, 12);
    expect(r.unstable).toBe(false);
    expect(r.reason).toBeNull();
    expect(r.preselect).toBe(true);
  });

  it("reports notional / stake as information only (no flag, even at ~213×)", () => {
    // notional / stake = φ(d) / (sd · price), independent of S and contracts.
    const { delta } = binaryDelta({ S: 150, K: 150, tauSec: 1800, sigmaAnnual: 0.5 });
    const r = hedgeForPosition({ ...base, delta, relGap: 0, stakeUsd: 100 * 0.5 });
    expect(r.notionalToStake).toBeCloseTo(r.notionalUsd / 50, 12);
    expect(r.notionalToStake as number).toBeGreaterThan(200);
    expect(r.unstable).toBe(false);
    expect(r.preselect).toBe(true);
    expect(hedgeForPosition({ ...base, delta: 0.01, stakeUsd: 0 }).notionalToStake).toBeNull();
  });

  it("NO contracts hedge with a long of the same size", () => {
    const yes = hedgeForPosition({ ...base, delta: 0.05 });
    const no = hedgeForPosition({ ...base, outcome: "NO", delta: 0.05 });
    expect(yes.side).toBe("short");
    expect(no.side).toBe("long");
    expect(no.baseUnits).toBe(yes.baseUnits);
  });

  it("rounds down to the lot size, never up", () => {
    // 100 · 0.0029 = 0.29 exactly in decimal; float noise must not drop it to 0.28.
    expect(hedgeForPosition({ ...base, delta: 0.0029 }).baseUnits).toBeCloseTo(0.29, 12);
    // 100 · 0.00299 = 0.299 → 0.29
    expect(hedgeForPosition({ ...base, delta: 0.00299 }).baseUnits).toBeCloseTo(0.29, 12);
  });

  it("floors with exact integer lots", () => {
    expect(floorToLot(0.009999999995, 0.01)).toBe(0);
    expect(floorToLot(0.29, 0.01)).toBe(0.29);
    expect(floorToLot(0.299, 0.01)).toBe(0.29);
    expect(floorToLot(1.23456789, 0.001)).toBe(1.234);
    expect(floorToLot(250, 100)).toBe(200); // lot above 1 (e.g. kBONK-style markets)
    expect(floorToLot(3e-7, 1e-7)).toBeCloseTo(3e-7, 20);
    expect(hedgeForPosition({ ...base, contracts: 1, delta: 0.009999999995 }).reason).toBe("below-minimum");
  });

  it("adds the builder fee in bps", () => {
    const r = hedgeForPosition({ ...base, delta: 0.01, builderBps: 2 });
    expect(r.feeUsd).toBeCloseTo(r.notionalUsd * (0.00035 + 0.0002), 12);
  });

  it("spec scenario 2: < 5 min and |S − K| < 0.1% → unstable, not pre-selected", () => {
    const r = hedgeForPosition({ ...base, delta: 0.01, tauSec: 240, relGap: 0.0005 });
    expect(r.unstable).toBe(true);
    expect(r.unstableReasons).toEqual(["high-gamma-near-expiry"]);
    expect(r.baseUnits).toBeGreaterThan(0);
    expect(r.preselect).toBe(false);
    // Either condition alone is not enough.
    expect(hedgeForPosition({ ...base, delta: 0.01, tauSec: 240, relGap: 0.002 }).unstable).toBe(false);
    expect(hedgeForPosition({ ...base, delta: 0.01, tauSec: 400, relGap: 0.0005 }).unstable).toBe(false);
  });

  it("spec scenario 3: below minimum size → reason, no order", () => {
    const r = hedgeForPosition({ ...base, delta: 0.00005, minSize: 0.01 });
    expect(r.reason).toBe("below-minimum");
    expect(r.baseUnits).toBe(0);
    expect(r.preselect).toBe(false);
    expect(hedgeForPosition({ ...base, delta: 0.0004, minSize: 0.05 }).reason).toBe("below-minimum");
  });

  it("zero delta or zero contracts → no hedge", () => {
    expect(hedgeForPosition({ ...base, delta: 0 })).toMatchObject({ side: null, reason: "no-delta" });
    expect(hedgeForPosition({ ...base, contracts: 0, delta: 0.01 }).reason).toBe("no-delta");
  });

  it("rejects bad inputs", () => {
    expect(() => hedgeForPosition({ ...base, delta: -0.1 })).toThrow(RangeError);
    expect(() => hedgeForPosition({ ...base, delta: 0.01, lotSize: 0 })).toThrow(RangeError);
    expect(() => hedgeForPosition({ ...base, delta: Number.NaN })).toThrow(RangeError);
    expect(() => hedgeForPosition({ ...base, delta: 0.01, tauSec: Number.POSITIVE_INFINITY })).toThrow(
      RangeError,
    );
  });
});

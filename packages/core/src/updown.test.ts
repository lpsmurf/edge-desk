import { describe, expect, it } from "vitest";
import { normCdf } from "./normal.js";
import { fairNo, fairYes, SECONDS_PER_YEAR } from "./updown.js";

const base = { S: 67_800, K: 67_600, tauSec: 40 * 60, sigmaAnnual: 0.45 };

describe("fairYes", () => {
  it("S = K with time left is slightly below 0.5 (the −√v/2 term)", () => {
    const r = fairYes({ ...base, S: 67_600 });
    expect(r.pYes).toBeLessThan(0.5);
    expect(r.pYes).toBeGreaterThan(0.499);
    expect(r.d).toBeCloseTo(-Math.sqrt(r.variance) / 2, 12);
  });

  it("spec acceptance case (40 min, +$200, 45% vol) is above 0.5", () => {
    expect(fairYes(base).pYes).toBeGreaterThan(0.5);
  });

  it("S ≫ K → ≈ 1, S ≪ K → ≈ 0", () => {
    expect(fairYes({ ...base, S: 80_000 }).pYes).toBeGreaterThan(0.999999);
    expect(fairYes({ ...base, S: 55_000 }).pYes).toBeLessThan(1e-6);
  });

  it("zero variance: ties go to YES, otherwise a step", () => {
    expect(fairYes({ ...base, S: 67_600, tauSec: 0 }).pYes).toBe(1);
    expect(fairYes({ ...base, S: 67_600, tauSec: -5 }).pYes).toBe(1);
    expect(fairYes({ ...base, S: 67_599.99, tauSec: 0 }).pYes).toBe(0);
    expect(fairYes({ ...base, sigmaAnnual: 0 }).pYes).toBe(1);
    expect(fairYes({ ...base, S: 67_500, sigmaAnnual: 0 }).pYes).toBe(0);
    expect(fairYes({ ...base, tauSec: 0 }).variance).toBe(0);
  });

  it("variance is full before the window and one third inside it", () => {
    const sigma = 0.5;
    const full = fairYes({ ...base, sigmaAnnual: sigma, tauSec: 300, twapSec: 60 }).variance;
    expect(full).toBeCloseTo((sigma ** 2 * (240 + 60 / 3)) / SECONDS_PER_YEAR, 15);
    // τ < w: only the averaged part, σ²·τ/3.
    const inside = fairYes({ ...base, sigmaAnnual: sigma, tauSec: 30, twapSec: 60 }).variance;
    expect(inside).toBeCloseTo((sigma ** 2 * (30 / 3)) / SECONDS_PER_YEAR, 15);
  });

  it("basis shifts the reference price", () => {
    const withBasis = fairYes({ ...base, S: 67_500, basis: 300 });
    const direct = fairYes({ ...base, S: 67_800 });
    expect(withBasis.pYes).toBeCloseTo(direct.pYes, 14);
  });

  it("is monotonic increasing in S", () => {
    let prev = -1;
    for (let S = 67_000; S <= 68_200; S += 50) {
      const p = fairYes({ ...base, S }).pYes;
      expect(p).toBeGreaterThan(prev);
      prev = p;
    }
  });

  it("fairNo = 1 − fairYes", () => {
    expect(fairNo(base) + fairYes(base).pYes).toBeCloseTo(1, 15);
  });

  it("validates inputs", () => {
    expect(() => fairYes({ ...base, S: 0 })).toThrow(RangeError);
    expect(() => fairYes({ ...base, K: -1 })).toThrow(RangeError);
    expect(() => fairYes({ ...base, S: Number.NaN })).toThrow(RangeError);
    expect(() => fairYes({ ...base, K: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => fairYes({ ...base, tauSec: Number.NaN })).toThrow(RangeError);
    expect(() => fairYes({ ...base, sigmaAnnual: -0.1 })).toThrow(RangeError);
    expect(() => fairYes({ ...base, twapSec: -1 })).toThrow(RangeError);
    expect(() => fairYes({ ...base, basis: -70_000 })).toThrow(RangeError);
  });
});

/** 32-bit LCG (Numerical Recipes constants), uniform in (0, 1). Deterministic for tests. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state + 0.5) / 4294967296;
  };
}

/** Box-Muller standard normal from a uniform source. */
function gaussian(u: () => number): () => number {
  return () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
}

describe("fairYes vs Monte Carlo (TWAP settlement)", () => {
  it("matches a 20k-path simulation of a GBM whose close is the 60 s average", () => {
    const S = 67_667.6; // ln(S/K) ≈ 0.001
    const K = 67_600;
    const sigma = 0.6;
    const tauSec = 300;
    const w = 60;
    const steps = 120; // half-second steps inside the window
    const paths = 20_000;
    const z = gaussian(lcg(20261202));

    const dtPre = (tauSec - w) / SECONDS_PER_YEAR;
    const dtIn = w / steps / SECONDS_PER_YEAR;
    let yes = 0;
    for (let i = 0; i < paths; i++) {
      // Martingale GBM: log drift −σ²/2.
      let logP = Math.log(S) - (sigma * sigma * dtPre) / 2 + sigma * Math.sqrt(dtPre) * z();
      let sum = 0;
      for (let j = 0; j < steps; j++) {
        logP += -(sigma * sigma * dtIn) / 2 + sigma * Math.sqrt(dtIn) * z();
        sum += Math.exp(logP);
      }
      if (sum / steps >= K) yes++;
    }
    const mc = yes / paths;
    const model = fairYes({ S, K, tauSec, sigmaAnnual: sigma, twapSec: w }).pYes;
    expect(Math.abs(model - mc)).toBeLessThan(0.01);
    // Sanity: the TWAP adjustment matters here (point-price model would differ).
    const point = normCdf(
      Math.log(S / K) / (sigma * Math.sqrt(tauSec / SECONDS_PER_YEAR)) -
        (sigma * Math.sqrt(tauSec / SECONDS_PER_YEAR)) / 2,
    );
    expect(point).toBeLessThan(model);
  });
});

describe("fairYes numerical robustness (Codex review)", () => {
  it("does not turn tiny positive volatility into certainty", () => {
    // before the fix sigma^2 underflowed to 0 and returned pYes = 1 (a fake +0.4 edge at ask 0.6)
    const r = fairYes({ S: 100, K: 100, tauSec: 300, sigmaAnnual: 1e-160 });
    expect(r.pYes).toBeCloseTo(0.5, 6);
  });
  it("prices extreme but finite prices without overflow to certainty", () => {
    expect(() => fairYes({ S: 1e308, K: 1e308, tauSec: 31_536_040, sigmaAnnual: 1, basis: 1e308 })).toThrow(
      RangeError,
    );
    const r = fairYes({ S: 1e300, K: 5e299, tauSec: 31_536_060, sigmaAnnual: 1 });
    expect(r.pYes).toBeGreaterThan(0.5);
    expect(r.pYes).toBeLessThan(0.8);
  });
});

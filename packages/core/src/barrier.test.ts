import { describe, expect, it } from "vitest";
import { BARRIER_MODEL_CONTINUOUS, barrierTouch, bridgeExtremes, terminalProbability } from "./barrier.js";
import { SECONDS_PER_YEAR } from "./updown.js";

const DAY = 86_400;

/** mulberry32: small seeded PRNG, uniform in (0, 1). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) + 0.5) / 4294967296;
  };
}

/** Standard normals via Box–Muller (both outputs used). */
function normals(u: () => number): () => number {
  let spare: number | null = null;
  return () => {
    if (spare !== null) {
      const z = spare;
      spare = null;
      return z;
    }
    const r = Math.sqrt(-2 * Math.log(u()));
    const th = 2 * Math.PI * u();
    spare = r * Math.sin(th);
    return r * Math.cos(th);
  };
}

/**
 * Seeded Monte Carlo of the same model: ln S steps with drift −σ²/2 per year. Continuous monitoring
 * uses the Brownian-bridge crossing probability between steps, exp(−2(a)(b)/(σ²Δt)) with a, b the
 * log-distances to the barrier at both ends; this is exact for Brownian motion with drift, so few steps
 * are needed. The crossing probability is accumulated (conditional expectation) instead of sampled.
 * discrete = true: the barrier is checked only at the step ends (no bridge).
 */
function mcTouch(
  dir: "low" | "high",
  S: number,
  B: number,
  tauSec: number,
  sigma: number,
  steps: number,
  discrete: boolean,
  paths = 100_000,
  seed = 12345,
): number {
  const z = normals(rng(seed));
  const T = tauSec / SECONDS_PER_YEAR;
  const dt = T / steps;
  const mu = -0.5 * sigma * sigma * dt;
  const sd = sigma * Math.sqrt(dt);
  const b = Math.log(B / S);
  const sign = dir === "low" ? 1 : -1; // distance to barrier = sign·(x − b) > 0 while not touched
  let total = 0;
  for (let p = 0; p < paths; p++) {
    let x = 0;
    let survive = 1;
    for (let i = 0; i < steps; i++) {
      const nx = x + mu + sd * z();
      const d0 = sign * (x - b);
      const d1 = sign * (nx - b);
      if (d1 <= 0) {
        survive = 0;
        break;
      }
      if (!discrete) survive *= 1 - Math.exp((-2 * d0 * d1) / (sd * sd));
      x = nx;
    }
    total += 1 - survive;
  }
  return total / paths;
}

const pYes = (r: ReturnType<typeof barrierTouch>): number => {
  if (!r.ok) throw new Error(r.error);
  return r.pYes;
};

// 20 parameter sets: direction, spot, barrier, days, sigma.
const CASES: ["low" | "high", number, number, number, number][] = [
  ["low", 51_987, 45_000, 28, 0.4],
  ["low", 51_987, 45_000, 28, 0.6],
  ["low", 51_987, 45_000, 90, 0.5],
  ["low", 100, 95, 7, 0.5],
  ["low", 100, 80, 365, 0.6],
  ["low", 100, 50, 365, 0.8],
  ["low", 100, 99, 1, 0.3],
  ["low", 100, 90, 30, 1.0],
  ["low", 100, 70, 180, 0.45],
  ["low", 100, 85, 60, 0.25],
  ["high", 51_987, 60_000, 28, 0.5],
  ["high", 51_987, 100_000, 28, 0.6],
  ["high", 100, 105, 7, 0.5],
  ["high", 100, 120, 365, 0.6],
  ["high", 100, 200, 365, 0.8],
  ["high", 100, 101, 1, 0.3],
  ["high", 100, 110, 30, 1.0],
  ["high", 100, 150, 180, 0.45],
  ["high", 100, 115, 60, 0.25],
  ["high", 100, 130, 90, 0.7],
];

describe("barrierTouch vs seeded Monte Carlo (SC-001)", () => {
  it("agrees within 0.5 pp on 20 parameter sets (continuous monitoring)", () => {
    let maxErr = 0;
    CASES.forEach(([dir, S, B, days, sigma], i) => {
      const closed = pYes(barrierTouch({ direction: dir, S, B, tauSec: days * DAY, sigmaAnnual: sigma }));
      const mc = mcTouch(dir, S, B, days * DAY, sigma, 8, false, 100_000, 1000 + i);
      const err = Math.abs(closed - mc);
      maxErr = Math.max(maxErr, err);
      expect(
        err,
        `case ${i} ${dir} S=${S} B=${B} ${days}d σ=${sigma}: closed ${closed} mc ${mc}`,
      ).toBeLessThan(0.005);
    });
    expect(maxErr).toBeLessThan(0.005);
  });

  it("daily monitoring: Broadie–Glasserman shift agrees with discrete MC within 0.5 pp", () => {
    const daily: ["low" | "high", number, number, number, number][] = [
      ["low", 51_987, 45_000, 28, 0.5],
      ["high", 100, 120, 60, 0.6],
      ["low", 100, 80, 90, 0.7],
    ];
    daily.forEach(([dir, S, B, days, sigma], i) => {
      const closed = pYes(
        barrierTouch({
          direction: dir,
          S,
          B,
          tauSec: days * DAY,
          sigmaAnnual: sigma,
          monitoringIntervalSec: DAY,
        }),
      );
      const mc = mcTouch(dir, S, B, days * DAY, sigma, days, true, 100_000, 77 + i);
      expect(Math.abs(closed - mc), `daily case ${i}: closed ${closed} mc ${mc}`).toBeLessThan(0.005);
      // Discrete monitoring can only lower the touch probability.
      const cont = pYes(barrierTouch({ direction: dir, S, B, tauSec: days * DAY, sigmaAnnual: sigma }));
      expect(closed).toBeLessThan(cont);
    });
  });
});

describe("barrierTouch under periodic monitoring (between-observation crossings)", () => {
  const base = { direction: "low" as const, B: 100, sigmaAnnual: 0.6, monitoringIntervalSec: DAY };

  it("spot past the barrier between observations is not a touch", () => {
    const r = barrierTouch({ ...base, S: 99, tauSec: DAY, observationsRemaining: 1 });
    if (!r.ok) throw new Error(r.error);
    expect(r.alreadyTouched).toBe(false);
    expect(r.pYes).toBeLessThan(1);
    // one observation left: exactly the terminal probability P(S_T < B)
    const t = terminalProbability(99, 100, DAY, 0.6);
    expect(t.ok && r.pYes).toBe(t.ok && t.pBelow);
  });

  it("one observation left matches a one-step MC of the observation", () => {
    const r = barrierTouch({ ...base, S: 99, tauSec: DAY, observationsRemaining: 1 });
    const mc = mcTouch("low", 99, 100, DAY, 0.6, 1, true, 100_000, 4242);
    expect(Math.abs(pYes(r) - mc)).toBeLessThan(0.005);
    // A path that dips below B and rebounds before the observation is a NO: MC from just above B agrees.
    const above = barrierTouch({ ...base, S: 100.5, tauSec: DAY, observationsRemaining: 1 });
    const mcAbove = mcTouch("low", 100.5, 100, DAY, 0.6, 1, true, 100_000, 4243);
    expect(Math.abs(pYes(above) - mcAbove)).toBeLessThan(0.005);
    const cont = barrierTouch({ direction: "low", S: 100.5, B: 100, tauSec: DAY, sigmaAnnual: 0.6 });
    expect(pYes(above)).toBeLessThan(pYes(cont));
  });

  it("spot past the shifted barrier with more observations left is a typed error", () => {
    const r = barrierTouch({ ...base, S: 95, tauSec: 10 * DAY, observationsRemaining: 10 });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain("between periodic observations");
    expect(barrierTouch({ ...base, S: 95, tauSec: 10 * DAY }).ok).toBe(false);
  });

  it("an observed settlement extreme through the barrier is a touch", () => {
    expect(barrierTouch({ ...base, S: 105, tauSec: 10 * DAY, extremeSoFar: 99.9 })).toMatchObject({
      ok: true,
      pYes: 1,
      alreadyTouched: true,
    });
  });

  it("observationsRemaining is validated", () => {
    expect(
      barrierTouch({
        direction: "low",
        S: 105,
        B: 100,
        tauSec: DAY,
        sigmaAnnual: 0.5,
        observationsRemaining: 1,
      }).ok,
    ).toBe(false);
    expect(barrierTouch({ ...base, S: 105, tauSec: DAY, observationsRemaining: 0 }).ok).toBe(false);
    expect(barrierTouch({ ...base, S: 105, tauSec: DAY, observationsRemaining: 1.5 }).ok).toBe(false);
  });
});

describe("barrierTouch properties", () => {
  it("drift factor kept: differs from the driftless-Brownian 2·Φ form", () => {
    const S = 100;
    const B = 70;
    const tau = 365 * DAY;
    const sigma = 0.8;
    const s = sigma;
    const x = Math.log(B / S);
    // Reflection without drift would give 2Φ(x/s); the drifted closed form must not equal it.
    const naive = 2 * (0.5 * (1 + erf(x / s / Math.SQRT2)));
    const p = pYes(barrierTouch({ direction: "low", S, B, tauSec: tau, sigmaAnnual: sigma }));
    expect(Math.abs(p - naive)).toBeGreaterThan(0.01);
  });

  it("mirror symmetry: swapping S and B swaps the direction, scaled by S/B", () => {
    const a = pYes(barrierTouch({ direction: "low", S: 120, B: 100, tauSec: 90 * DAY, sigmaAnnual: 0.5 }));
    const b = pYes(barrierTouch({ direction: "high", S: 100, B: 120, tauSec: 90 * DAY, sigmaAnnual: 0.5 }));
    // Martingale price: hitting the lower barrier is likelier than an equal log-distance upper one.
    expect(a).toBeGreaterThan(b);
    // Exact relation for zero price drift: P_high(S, B) = Φ(−x/s − s/2) + (S/B)Φ(−x/s + s/2)
    // and P_low(B, S) with x_low = −x gives Φ(−x/s + s/2) + (B/S)Φ(−x/s − s/2); hence
    // P_high(S,B) = (S/B) · P_low(B,S).
    expect(b).toBeCloseTo((100 / 120) * a, 12);
  });

  it("monotone: closer barrier, more time and more volatility raise the touch probability", () => {
    const base = { direction: "low" as const, S: 100, B: 85, tauSec: 60 * DAY, sigmaAnnual: 0.5 };
    const p0 = pYes(barrierTouch(base));
    expect(pYes(barrierTouch({ ...base, B: 90 }))).toBeGreaterThan(p0);
    expect(pYes(barrierTouch({ ...base, tauSec: 120 * DAY }))).toBeGreaterThan(p0);
    expect(pYes(barrierTouch({ ...base, sigmaAnnual: 0.7 }))).toBeGreaterThan(p0);
    const hi = { direction: "high" as const, S: 100, B: 115, tauSec: 60 * DAY, sigmaAnnual: 0.5 };
    const h0 = pYes(barrierTouch(hi));
    expect(pYes(barrierTouch({ ...hi, B: 110 }))).toBeGreaterThan(h0);
    expect(pYes(barrierTouch({ ...hi, tauSec: 120 * DAY }))).toBeGreaterThan(h0);
    expect(pYes(barrierTouch({ ...hi, sigmaAnnual: 0.7 }))).toBeGreaterThan(h0);
  });

  it("tends to 1 as spot approaches the barrier", () => {
    const p = pYes(
      barrierTouch({ direction: "low", S: 100.0001, B: 100, tauSec: 30 * DAY, sigmaAnnual: 0.5 }),
    );
    expect(p).toBeGreaterThan(0.999);
  });

  it("already touched returns exactly 1", () => {
    const viaExtreme = barrierTouch({
      direction: "low",
      S: 51_987,
      B: 45_000,
      tauSec: 28 * DAY,
      sigmaAnnual: 0.5,
      extremeSoFar: 44_999,
    });
    expect(viaExtreme).toMatchObject({ ok: true, pYes: 1, alreadyTouched: true, nearZero: false });
    const viaSpot = barrierTouch({ direction: "high", S: 120, B: 100, tauSec: 0, sigmaAnnual: 0.5 });
    expect(viaSpot).toMatchObject({ ok: true, pYes: 1, alreadyTouched: true });
    // Extreme exactly at the barrier did not trade "below" it.
    const at = barrierTouch({
      direction: "low",
      S: 51_987,
      B: 45_000,
      tauSec: 28 * DAY,
      sigmaAnnual: 0.5,
      extremeSoFar: 45_000,
    });
    expect(at.ok && at.alreadyTouched).toBe(false);
  });

  it("no time left or zero vol: 0 unless touched", () => {
    expect(pYes(barrierTouch({ direction: "low", S: 100, B: 90, tauSec: 0, sigmaAnnual: 0.5 }))).toBe(0);
    expect(pYes(barrierTouch({ direction: "low", S: 100, B: 90, tauSec: -5, sigmaAnnual: 0.5 }))).toBe(0);
    expect(pYes(barrierTouch({ direction: "high", S: 100, B: 110, tauSec: DAY, sigmaAnnual: 0 }))).toBe(0);
  });

  it("flags far barriers as ≈0", () => {
    const r = barrierTouch({ direction: "high", S: 51_987, B: 200_000, tauSec: 28 * DAY, sigmaAnnual: 0.5 });
    expect(r.ok && r.nearZero).toBe(true);
    expect(r.ok && r.model).toBe(BARRIER_MODEL_CONTINUOUS);
  });

  it("invalid inputs give a typed error, never throw", () => {
    const base = { direction: "low" as const, S: 100, B: 90, tauSec: DAY, sigmaAnnual: 0.5 };
    expect(barrierTouch({ ...base, S: 0 }).ok).toBe(false);
    expect(barrierTouch({ ...base, B: Number.NaN }).ok).toBe(false);
    expect(barrierTouch({ ...base, sigmaAnnual: -1 }).ok).toBe(false);
    expect(barrierTouch({ ...base, tauSec: Number.POSITIVE_INFINITY }).ok).toBe(false);
    expect(barrierTouch({ ...base, extremeSoFar: -1 }).ok).toBe(false);
    expect(barrierTouch({ ...base, monitoringIntervalSec: 0 }).ok).toBe(false);
    expect(barrierTouch({ ...base, direction: "sideways" as "low" }).ok).toBe(false);
  });
});

describe("terminalProbability", () => {
  it("matches the log-normal CDF and a seeded MC", () => {
    const r = terminalProbability(51_987, 200_000, 28 * DAY, 0.6);
    if (!r.ok) throw new Error(r.error);
    expect(r.pAbove + r.pBelow).toBeCloseTo(1, 15);
    expect(r.pAbove).toBeLessThan(1e-6);
    const z = normals(rng(9));
    const T = 90 / 365;
    const sigma = 0.6;
    let above = 0;
    const n = 100_000;
    for (let i = 0; i < n; i++) {
      if (100 * Math.exp(-0.5 * sigma * sigma * T + sigma * Math.sqrt(T) * z()) > 110) above++;
    }
    const t = terminalProbability(100, 110, 90 * DAY, sigma);
    expect(t.ok && Math.abs(t.pAbove - above / n)).toBeLessThan(0.005);
  });
  it("step at expiry and typed errors", () => {
    expect(terminalProbability(100, 90, 0, 0.5)).toEqual({ ok: true, pAbove: 1, pBelow: 0 });
    expect(terminalProbability(100, 100, 0, 0.5)).toEqual({ ok: true, pAbove: 0, pBelow: 0 });
    const e = terminalProbability(100, -1, DAY, 0.5);
    expect(e.ok).toBe(false);
    expect(!e.ok && e.error).toContain("K");
  });
});

/** Abramowitz–Stegun 7.1.26 erf, only for the naive comparison above. */
function erf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496735) * t + 0.254829592) *
      t *
      Math.exp(-x * x);
  return x >= 0 ? y : -y;
}

describe("bridgeExtremes", () => {
  const M = 60_000;
  const t0 = Date.UTC(2026, 11, 3, 0, 0);
  const bars = (n: number, f: (i: number) => [number, number] = () => [100, 101]) =>
    Array.from({ length: n }, (_, i) => ({ t: t0 + i * M, l: f(i)[0], h: f(i)[1] }));

  it("folds lows and highs from the YTD minute through the forming minute", () => {
    // gap 00:00:10 → 00:59:30: minutes 00:00 … 00:59, 60 candles, the last one forming
    const b = bridgeExtremes(
      bars(60, (i) => (i === 30 ? [90, 102] : [100, 101])),
      t0 + 10_000,
      t0 + 59 * M + 30_000,
      "x",
    );
    expect(b).toMatchObject({
      complete: true,
      low: 90,
      high: 102,
      bars: 60,
      coveredToMs: t0 + 59 * M + 30_000,
    });
  });
  it("regression: zero candles over a 90 s gap is unobserved, never complete", () => {
    const b = bridgeExtremes([], t0 + 10_000, t0 + 100_000, "x");
    expect(b.complete).toBe(false);
    expect(b.reason).toContain("unobserved");
    expect(bridgeExtremes([], t0, t0, "x").complete).toBe(false);
  });
  it("no end slack: a missing forming-minute candle leaves the tail unobserved", () => {
    const b = bridgeExtremes(bars(59), t0, t0 + 59 * M + 5_000, "x");
    expect(b.complete).toBe(false);
    expect(b.reason).toContain("current minute");
    expect(b.coveredToMs).toBe(t0 + 59 * M);
  });
  it("incomplete on a hole or a late start, but keeps the extremes seen", () => {
    const holed = bars(61, (i) => (i === 5 ? [80, 101] : [100, 101])).filter((_, i) => i !== 30);
    const h = bridgeExtremes(holed, t0, t0 + 60 * M, "x");
    expect(h.complete).toBe(false);
    expect(h.reason).toContain("hole");
    expect(h.low).toBe(80);
    const late = bars(61).slice(1);
    expect(bridgeExtremes(late, t0 + 30_000, t0 + 60 * M, "x").reason).toContain("minute of the YTD reading");
  });
  it("ignores candles outside the gap and rejects invalid ones", () => {
    const b = bridgeExtremes(
      bars(120, (i) => (i < 30 ? [50, 101] : [100, 101])),
      t0 + 30 * M,
      t0 + 119 * M,
      "x",
    );
    expect(b).toMatchObject({ complete: true, low: 100 });
    expect(bridgeExtremes([{ t: t0, l: 0, h: 1 }], t0, t0 + 1000, "x").complete).toBe(false);
    expect(bridgeExtremes(bars(1), t0 + 1000, t0, "x").reason).toBe("invalid bridge range");
  });
});

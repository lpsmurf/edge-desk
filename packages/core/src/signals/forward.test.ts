import { describe, expect, it } from "vitest";
import {
  bhQValues,
  declusterEvents,
  forwardReturn,
  mulberry32,
  type SignalEvent,
  scoreSignalType,
} from "./forward.js";

const H = 3_600_000;
const flat = (p: number) => () => p;

describe("forwardReturn", () => {
  const prices = (t: number) => (t === 0 ? 100 : t === H ? 110 : null);
  it("long: simple return minus 2x fee", () => {
    expect(forwardReturn(prices, 0, H, "BULLISH", 0.001)).toBeCloseTo(0.1 - 0.002, 12);
  });
  it("short flips the sign before fees", () => {
    expect(forwardReturn(prices, 0, H, "BEARISH", 0.001)).toBeCloseTo(-0.1 - 0.002, 12);
  });
  it("defaults to 0.035% taker fee", () => {
    expect(forwardReturn(flat(100), 0, H, "BULLISH")).toBeCloseTo(-0.0007, 12);
  });
  it("null when a price is missing or not positive", () => {
    expect(forwardReturn(prices, 5, H, "BULLISH")).toBeNull();
    expect(forwardReturn(flat(0), 0, H, "BULLISH")).toBeNull();
    expect(forwardReturn(flat(Number.NaN), 0, H, "BULLISH")).toBeNull();
  });
  it("rejects non-finite inputs and bad horizons", () => {
    expect(() => forwardReturn(prices, Number.NaN, H, "BULLISH")).toThrow();
    expect(() => forwardReturn(prices, 0, 0, "BULLISH")).toThrow();
    expect(() => forwardReturn(prices, 0, H, "BULLISH", -1)).toThrow();
    expect(() => forwardReturn(prices, 0, H, "BULLISH", Number.POSITIVE_INFINITY)).toThrow();
  });
});

describe("mulberry32", () => {
  it("is deterministic and in [0,1)", () => {
    const a = mulberry32(7);
    const b = mulberry32(7);
    for (let i = 0; i < 20; i++) {
      const x = a();
      expect(x).toBe(b());
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
  });
});

// Price rises 1% per hour, so every long entry earns the same.
const rising = (_s: string, t: number) => (t < 0 || t > 1000 * H ? null : 100 * 1.01 ** Math.floor(t / H));
const period = { periodStartMs: 0, periodEndMs: 900 * H };
function events(n: number, direction: "BULLISH" | "BEARISH" = "BULLISH"): SignalEvent[] {
  return Array.from({ length: n }, (_, i) => ({ symbol: "SOL", tsMs: (i + 1) * 10 * H, direction }));
}

describe("scoreSignalType", () => {
  it("is deterministic for a seed", () => {
    const run = () =>
      scoreSignalType({
        events: events(40),
        priceAt: rising,
        horizonsMs: [H],
        seed: 1,
        sims: 200,
        ...period,
      });
    expect(run()).toEqual(run());
  });
  it("hand values on a constant-drift series: real equals control, percentile 0.5", () => {
    const [r] = scoreSignalType({
      events: events(40),
      priceAt: rising,
      horizonsMs: [H],
      seed: 1,
      sims: 200,
      ...period,
    });
    expect(r?.n).toBe(40);
    expect(r?.meanNet).toBeCloseTo(0.01 - 0.0007, 10);
    expect(r?.hitRate).toBe(1);
    expect(r?.controlMean).toBeCloseTo(0.01 - 0.0007, 10);
    expect(r?.percentile).toBeGreaterThan(0.3); // ties up to float noise
    expect(r?.percentile).toBeLessThan(0.7);
    expect(r?.verdict).toBe("no-better-than-random");
  });
  it("beats random when entries sit before the only jumps", () => {
    const jumpAt = (k: number) => k % 10 === 0;
    const price = (_s: string, t: number) => {
      if (t < 0 || t > 1000 * H) return null;
      let p = 100;
      for (let k = 1; k <= Math.floor(t / H); k++) if (jumpAt(k)) p *= 1.05;
      return p;
    };
    const ev = Array.from({ length: 40 }, (_, i) => ({
      symbol: "SOL",
      tsMs: ((i + 1) * 10 - 1) * H,
      direction: "BULLISH" as const,
    }));
    const [r] = scoreSignalType({
      events: ev,
      priceAt: price,
      horizonsMs: [H],
      seed: 3,
      sims: 200,
      ...period,
    });
    expect(r?.verdict).toBe("beat-random");
    expect(r?.percentile).toBeGreaterThanOrEqual(0.95);
  });
  it("worse than random when entries sit before the only drops", () => {
    const price = (_s: string, t: number) => {
      if (t < 0 || t > 1000 * H) return null;
      let p = 100;
      for (let k = 1; k <= Math.floor(t / H); k++) if (k % 10 === 0) p *= 0.95;
      return p;
    };
    const ev = Array.from({ length: 40 }, (_, i) => ({
      symbol: "SOL",
      tsMs: ((i + 1) * 10 - 1) * H,
      direction: "BULLISH" as const,
    }));
    const [r] = scoreSignalType({
      events: ev,
      priceAt: price,
      horizonsMs: [H],
      seed: 3,
      sims: 200,
      ...period,
    });
    expect(r?.verdict).toBe("worse-than-random");
  });
  it("not-enough-signals below the minimum, still reports the mean", () => {
    const [r] = scoreSignalType({ events: events(5), priceAt: rising, horizonsMs: [H], seed: 1, ...period });
    expect(r?.verdict).toBe("not-enough-signals");
    expect(r?.n).toBe(5);
    expect(r?.percentile).toBeNull();
  });
  it("skips signals with missing prices and counts them", () => {
    const ev = [...events(35), { symbol: "SOL", tsMs: 5000 * H, direction: "BULLISH" as const }];
    const [r] = scoreSignalType({
      events: ev,
      priceAt: rising,
      horizonsMs: [H],
      seed: 1,
      sims: 50,
      ...period,
    });
    expect(r?.n).toBe(35);
    expect(r?.skipped).toBe(1);
  });
  it("insufficient-data when most control draws hit gaps", () => {
    const sparse = (_s: string, t: number) => (t >= 0 && t <= 20 * H ? 100 : null);
    const ev = Array.from({ length: 10 }, (_, i) => ({
      symbol: "SOL",
      tsMs: (i + 1) * H,
      direction: "BULLISH" as const,
    }));
    const [r] = scoreSignalType({
      events: ev,
      priceAt: sparse,
      horizonsMs: [H],
      seed: 1,
      sims: 50,
      minSignals: 5,
      periodStartMs: 0,
      periodEndMs: 1000 * H,
    });
    expect(r?.verdict).toBe("insufficient-data");
  });
  it("rejects bad period and sims", () => {
    const base = { events: events(40), priceAt: rising, horizonsMs: [H], seed: 1 };
    expect(() => scoreSignalType({ ...base, periodStartMs: 5, periodEndMs: 5 })).toThrow();
    expect(() => scoreSignalType({ ...base, ...period, sims: 0 })).toThrow();
    expect(() => scoreSignalType({ ...base, ...period, seed: Number.NaN })).toThrow();
  });
});

describe("declusterEvents", () => {
  it("drops events starting before the previous kept event's horizon ends, per asset", () => {
    const mk = (symbol: string, h: number): SignalEvent => ({ symbol, tsMs: h * H, direction: "BULLISH" });
    const kept = declusterEvents(
      [mk("A", 0), mk("A", 3), mk("B", 1), mk("A", 4), mk("A", 5), mk("A", 8)],
      4 * H,
    );
    expect(kept.map((e) => `${e.symbol}${e.tsMs / H}`)).toEqual(["A0", "B1", "A4", "A8"]);
  });
});

describe("bhQValues", () => {
  it("matches a hand calculation and keeps input order", () => {
    // sorted p: .01 .02 .03 .5 -> raw .04 .04 .04 .5 -> monotone .04 .04 .04 .5
    const q = bhQValues([0.5, 0.01, 0.03, 0.02]);
    expect(q[0]).toBeCloseTo(0.5, 12);
    expect(q[1]).toBeCloseTo(0.04, 12);
    expect(q[2]).toBeCloseTo(0.04, 12);
    expect(q[3]).toBeCloseTo(0.04, 12);
  });
});

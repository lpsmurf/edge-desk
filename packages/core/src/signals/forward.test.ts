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
const period = {};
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
  it("insufficient-data when most shifted draws hit price gaps", () => {
    const known = new Set([1, 2, 50, 51].map((h) => h * H));
    const sparse = (_s: string, t: number) => (known.has(t) ? 100 : null);
    const ev = [1, 50].map((h) => ({ symbol: "SOL", tsMs: h * H, direction: "BULLISH" as const }));
    const [r] = scoreSignalType({
      events: ev,
      priceAt: sparse,
      horizonsMs: [H],
      seed: 1,
      sims: 50,
      minSignals: 2,
    });
    expect(r?.verdict).toBe("insufficient-data");
  });
  it("rejects bad step, sims and seed", () => {
    const base = { events: events(40), priceAt: rising, horizonsMs: [H], seed: 1 };
    expect(() => scoreSignalType({ ...base, entryStepMs: 0 })).toThrow();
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

describe("declusterEvents on executable entries", () => {
  it("snaps to the next hour open before comparing, so same-hour signals count once", () => {
    const mk = (min: number): SignalEvent => ({ symbol: "A", tsMs: min * 60_000, direction: "BULLISH" });
    // 10:10 and 10:50 both enter at 11:00 -> one trade; 12:10 enters 13:00, 2h after -> kept (h=2h).
    const kept = declusterEvents([mk(10 * 60 + 10), mk(10 * 60 + 50), mk(12 * 60 + 10)], 2 * H);
    expect(kept.map((e) => e.tsMs / 60_000)).toEqual([610, 730]);
  });
  it("drops an event whose entry is inside the previous horizon even if raw times are an hour apart", () => {
    const mk = (min: number): SignalEvent => ({ symbol: "A", tsMs: min * 60_000, direction: "BULLISH" });
    // entries 11:00 and 12:00 with a 2h horizon -> second dropped
    const kept = declusterEvents([mk(10 * 60 + 5), mk(11 * 60 + 59)], 2 * H);
    expect(kept).toHaveLength(1);
  });
});

describe("synchronized time-shift control", () => {
  // Two assets move together: both jump +5% in the same hours.
  const jumpHour = (k: number) => k % 7 === 0;
  const px = (_s: string, t: number) => {
    if (t < 0 || t > 5000 * H) return null;
    let p = 100;
    for (let k = 1; k <= Math.floor(t / H); k++) if (jumpHour(k)) p *= 1.05;
    return p;
  };
  const pairs = (n: number): SignalEvent[] =>
    Array.from({ length: n }, (_, i) => [
      { symbol: "A", tsMs: (i + 1) * 20 * H + 30 * 60_000, direction: "BULLISH" as const },
      { symbol: "B", tsMs: (i + 1) * 20 * H + 30 * 60_000, direction: "BULLISH" as const },
    ]).flat();

  it("is deterministic and one shift moves every event together (identical A/B legs)", () => {
    const run = () =>
      scoreSignalType({ events: pairs(20), priceAt: px, horizonsMs: [H], seed: 5, sims: 100 });
    expect(run()).toEqual(run());
    // Perfectly correlated assets: the control mean of A+B equals that of A alone.
    const both = scoreSignalType({ events: pairs(20), priceAt: px, horizonsMs: [H], seed: 5, sims: 100 })[0];
    const onlyA = scoreSignalType({
      events: pairs(20).filter((e) => e.symbol === "A"),
      priceAt: px,
      horizonsMs: [H],
      seed: 5,
      sims: 100,
      minSignals: 20,
    })[0];
    expect(both?.n).toBe(40);
    expect(both?.controlP5).toBeCloseTo(onlyA?.controlP5 ?? Number.NaN, 12);
    expect(both?.controlP95).toBeCloseTo(onlyA?.controlP95 ?? Number.NaN, 12);
  });
  it("uses the group's own window: controls never see prices outside [first entry, last entry + horizon]", () => {
    const seen: number[] = [];
    const spy = (s: string, t: number) => {
      seen.push(t);
      return px(s, t);
    };
    const ev = pairs(20);
    scoreSignalType({ events: ev, priceAt: spy, horizonsMs: [H], seed: 5, sims: 50 });
    const first = 20 * H + H; // first entry: 00:30 snaps to next hour
    const last = 20 * 20 * H + H;
    expect(Math.min(...seen)).toBeGreaterThanOrEqual(first);
    expect(Math.max(...seen)).toBeLessThanOrEqual(last + H);
  });
  it("degenerate windows give not-enough-signals instead of throwing", () => {
    const same = Array.from({ length: 40 }, () => ({
      symbol: "A",
      tsMs: 5 * H,
      direction: "BULLISH" as const,
    }));
    const [r] = scoreSignalType({
      events: same,
      priceAt: px,
      horizonsMs: [H],
      seed: 1,
      sims: 50,
      minSignals: 1,
    });
    expect(r?.verdict).toBe("not-enough-signals");
    const short = [0, 1, 2].map((i) => ({ symbol: "A", tsMs: (5 + i) * H, direction: "BULLISH" as const }));
    const [q] = scoreSignalType({
      events: short,
      priceAt: px,
      horizonsMs: [24 * H],
      seed: 1,
      sims: 50,
      minSignals: 1,
    });
    expect(q?.verdict).toBe("not-enough-signals");
  });
});

import { describe, expect, it } from "vitest";
import type { Direction, RoundTrip } from "./roundtrips.js";
import { mulberry32, scoreTrader, skillVerdict } from "./skill.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const FEE = 0.00035;

/** A round trip priced the same way the control prices its simulated trips. */
function trip(
  priceAt: (s: string, t: number) => number | null,
  symbol: string,
  direction: Direction,
  openTs: number,
  holdMs: number,
  notionalUsd: number,
): RoundTrip {
  const entry = priceAt(symbol, openTs) as number;
  const exit = priceAt(symbol, openTs + holdMs) as number;
  const qty = notionalUsd / entry;
  const pnlUsd = (direction === "long" ? 1 : -1) * qty * (exit - entry);
  const feesUsd = FEE * (notionalUsd + qty * exit);
  return {
    symbol,
    direction,
    openTs,
    closeTs: openTs + holdMs,
    holdMs,
    notionalUsd,
    entryVwap: entry,
    exitVwap: exit,
    pnlUsd,
    feesUsd,
    netPnlUsd: pnlUsd - feesUsd,
    liquidated: false,
  };
}

/** 1-minute random-walk price series (log-normal steps), looked up by flooring to the minute. */
function randomWalk(
  seed: number,
  minutes: number,
  volPerMin = 0.001,
): (s: string, t: number) => number | null {
  const rand = mulberry32(seed);
  const prices = new Float64Array(minutes + 1);
  let p = 100;
  for (let i = 0; i <= minutes; i++) {
    prices[i] = p;
    // sum of 3 uniforms ~ roughly normal, mean 0
    const z = (rand() + rand() + rand() - 1.5) * 2;
    p *= Math.exp(volPerMin * z);
  }
  return (_s, t) => {
    const i = Math.floor(t / MIN);
    return i >= 0 && i <= minutes ? (prices[i] as number) : null;
  };
}

describe("skillVerdict", () => {
  it("applies thresholds and the minimum trip count", () => {
    expect(skillVerdict(0.99, 14)).toBe("not-enough-trades");
    expect(skillVerdict(0.95, 15)).toBe("likely-skill");
    expect(skillVerdict(0.94, 15)).toBe("maybe-skill");
    expect(skillVerdict(0.75, 15)).toBe("maybe-skill");
    expect(skillVerdict(0.5, 15)).toBe("cant-tell");
    expect(skillVerdict(0.26, 15)).toBe("cant-tell");
    expect(skillVerdict(0.25, 15)).toBe("likely-luck");
    expect(skillVerdict(0, 15)).toBe("likely-luck");
  });
});

describe("scoreTrader", () => {
  const days = 2;
  const priceAt = randomWalk(7, days * 24 * 60);
  const rand = mulberry32(99);
  const trips = Array.from({ length: 20 }, () => {
    const hold = (10 + Math.floor(rand() * 120)) * MIN;
    const open = Math.floor(rand() * (days * DAY - hold));
    return trip(priceAt, "SOL", rand() < 0.5 ? "long" : "short", open, hold, 1000);
  });

  it("is deterministic for a seed and changes with the seed", () => {
    const args = { trips, priceAt, periodStartMs: 0, periodEndMs: days * DAY, sims: 200, seed: 1 };
    const a = scoreTrader(args);
    expect(scoreTrader(args)).toEqual(a);
    expect(scoreTrader({ ...args, seed: 2 }).simMean).not.toBe(a.simMean);
    expect(a.trips).toBe(20);
    expect(a.draws).toBe(4000);
    expect(a.skippedNoPrice).toBe(0);
    expect(a.simP5 as number).toBeLessThanOrEqual(a.simP50 as number);
    expect(a.simP50 as number).toBeLessThanOrEqual(a.simP95 as number);
  });

  it("reports totals and win rate from the real trips", () => {
    const r = scoreTrader({ trips, priceAt, periodStartMs: 0, periodEndMs: days * DAY, sims: 10, seed: 1 });
    expect(r.realTotalNet).toBeCloseTo(
      trips.reduce((s, t) => s + t.netPnlUsd, 0),
      9,
    );
    expect(r.winRate).toBeCloseTo(trips.filter((t) => t.netPnlUsd > 0).length / 20, 12);
  });

  it("a trader who buys every trough of a deterministic cycle scores likely-skill", () => {
    // Price oscillates with a 1h period; trader buys at each trough and sells 30 min later at the peak.
    const cycle = (_s: string, t: number) => 100 - 5 * Math.cos((2 * Math.PI * t) / HOUR);
    const real = Array.from({ length: 20 }, (_, i) => trip(cycle, "BTC", "long", i * HOUR, HOUR / 2, 1000));
    const r = scoreTrader({ trips: real, priceAt: cycle, periodStartMs: 0, periodEndMs: DAY, seed: 3 });
    expect(r.percentile).toBe(1);
    expect(r.verdict).toBe("likely-skill");
  });

  it("being long in a steady uptrend is not credited (direction held fixed)", () => {
    // Exponential trend: every long of the same hold earns the same return, so controls tie with the trader.
    const trend = (_s: string, t: number) => 100 * Math.exp((0.01 * t) / HOUR);
    const real = Array.from({ length: 20 }, (_, i) => trip(trend, "BTC", "long", i * HOUR, HOUR, 1000));
    const r = scoreTrader({
      trips: real,
      priceAt: trend,
      periodStartMs: 0,
      periodEndMs: DAY,
      sims: 200,
      seed: 4,
    });
    expect(r.realTotalNet).toBeGreaterThan(0);
    expect(r.percentile).toBeCloseTo(0.5, 12);
    expect(r.verdict).toBe("cant-tell");
  });

  it("below minTrips the verdict is not-enough-trades but numbers are still computed", () => {
    const r = scoreTrader({
      trips: trips.slice(0, 5),
      priceAt,
      periodStartMs: 0,
      periodEndMs: days * DAY,
      sims: 50,
      seed: 1,
    });
    expect(r.verdict).toBe("not-enough-trades");
    expect(r.percentile).not.toBeNull();
  });

  it("no trips gives not-enough-trades and null statistics", () => {
    const r = scoreTrader({ trips: [], priceAt, periodStartMs: 0, periodEndMs: DAY, seed: 1, minTrips: 0 });
    expect(r.verdict).toBe("not-enough-trades");
    expect(r.percentile).toBeNull();
    expect(r.winRate).toBeNull();
  });

  it("counts skipped draws for missing prices and over-long holds", () => {
    const gappy = (s: string, t: number) => (s === "ETH" ? null : priceAt(s, t));
    const real = [...trips.slice(0, 3)];
    const eth = { ...(trips[3] as RoundTrip), symbol: "ETH" };
    const long = { ...(trips[4] as RoundTrip), holdMs: 3 * DAY };
    const r = scoreTrader({
      trips: [...real, eth, long],
      priceAt: gappy,
      periodStartMs: 0,
      periodEndMs: days * DAY,
      sims: 100,
      seed: 1,
    });
    expect(r.draws).toBe(500);
    expect(r.skippedNoPrice).toBe(100);
    expect(r.skippedTooLong).toBe(100);
  });

  it("rejects malformed inputs", () => {
    const base = { trips, priceAt, periodStartMs: 0, periodEndMs: DAY, seed: 1 };
    expect(() => scoreTrader({ ...base, periodEndMs: 0 })).toThrow(RangeError);
    expect(() => scoreTrader({ ...base, sims: 0 })).toThrow(RangeError);
    expect(() => scoreTrader({ ...base, takerFee: -1 })).toThrow(RangeError);
    expect(() => scoreTrader({ ...base, trips: [{ ...(trips[0] as RoundTrip), notionalUsd: 0 }] })).toThrow(
      RangeError,
    );
  });
});

describe("scoreTrader false-positive rate (SC-002)", () => {
  it("random-entry traders are labelled likely-skill at most 10% of the time", () => {
    const days = 14;
    const minutes = days * 24 * 60;
    const period = days * DAY;
    const priceAt = randomWalk(2026, minutes);
    const rand = mulberry32(12345);
    const traders = 200;
    let likelySkill = 0;
    let percentileSum = 0;
    for (let k = 0; k < traders; k++) {
      const trips = Array.from({ length: 30 }, () => {
        const hold = (5 + Math.floor(rand() * 715)) * MIN; // 5 min .. 12 h
        const open = rand() * (period - hold);
        const notional = 100 + rand() * 9900;
        return trip(priceAt, "SOL", rand() < 0.5 ? "long" : "short", open, hold, notional);
      });
      const r = scoreTrader({
        trips,
        priceAt,
        periodStartMs: 0,
        periodEndMs: period,
        sims: 300,
        seed: k + 1,
      });
      if (r.verdict === "likely-skill") likelySkill++;
      percentileSum += r.percentile as number;
    }
    const rate = likelySkill / traders;
    expect(rate).toBeLessThanOrEqual(0.1);
    // Under the null the percentile is ~uniform: mean near 0.5.
    expect(percentileSum / traders).toBeGreaterThan(0.4);
    expect(percentileSum / traders).toBeLessThan(0.6);
  });
});

import { describe, expect, it } from "vitest";
import { mulberry32 } from "../signals/forward.js";
import { buildRoundTrips, type Direction, type Fill, type RoundTrip } from "./roundtrips.js";
import { scoreTrader, skillVerdict } from "./skill.js";

type PriceAt = (s: string, t: number) => number | null;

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
    segments: [{ openOffsetMs: 0, closeOffsetMs: holdMs, notionalUsd }],
  };
}

/** Fill priced from `priceAt` with the taker fee on its notional. */
function fillAt(priceAt: PriceAt, symbol: string, ts: number, side: "buy" | "sell", baseQty: number): Fill {
  const priceUsd = priceAt(symbol, ts) as number;
  return {
    ts,
    symbol,
    side,
    baseQty,
    priceUsd,
    feeUsd: FEE * baseQty * priceUsd,
    isLiquidation: false,
    tradeId: `${symbol}-${ts}-${side}`,
  };
}

/**
 * A random-entry trip with a scale-in and a partial close (random order), built from fills so its
 * segments come from the FIFO matcher. One symbol per trip keeps trips from overlapping.
 */
function scaledTrip(priceAt: PriceAt, rand: () => number, symbol: string, period: number): RoundTrip {
  const hold = (5 + Math.floor(rand() * 715)) * MIN;
  const t0 = rand() * (period - hold);
  const [a, b] = [rand() * hold, rand() * hold].sort((x, y) => x - y) as [number, number];
  const buy = rand() < 0.5;
  const open = buy ? "buy" : "sell";
  const close = buy ? "sell" : "buy";
  const q1 = 1 + rand() * 99;
  const q2 = 1 + rand() * 99;
  const frac = 0.1 + rand() * 0.8;
  const scaleFirst = rand() < 0.5;
  const fills: Fill[] = [fillAt(priceAt, symbol, t0, open, q1)];
  let pos = q1;
  if (scaleFirst) {
    fills.push(fillAt(priceAt, symbol, t0 + a, open, q2));
    pos += q2;
    fills.push(fillAt(priceAt, symbol, t0 + b, close, pos * frac));
    pos -= pos * frac;
  } else {
    fills.push(fillAt(priceAt, symbol, t0 + a, close, pos * frac));
    pos -= pos * frac;
    fills.push(fillAt(priceAt, symbol, t0 + b, open, q2));
    pos += q2;
  }
  fills.push(fillAt(priceAt, symbol, t0 + hold, close, pos));
  const { trips, open: left } = buildRoundTrips(fills);
  if (trips.length !== 1 || left.length !== 0) throw new Error("scaledTrip: expected one closed trip");
  return trips[0] as RoundTrip;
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
    expect(skillVerdict(Number.NaN, 15)).toBe("insufficient-data");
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
  const base = { trips, priceAt, periodStartMs: 0, periodEndMs: days * DAY, seed: 1 };

  it("is deterministic for a seed and changes with the seed", () => {
    const args = { ...base, sims: 200 };
    const a = scoreTrader(args);
    expect(scoreTrader(args)).toEqual(a);
    expect(scoreTrader({ ...args, seed: 2 }).simMean).not.toBe(a.simMean);
    expect(a.trips).toBe(20);
    expect(a.eligibleTrips).toBe(20);
    expect(a.validSims).toBe(200);
    expect(a.percentile).not.toBeNull();
    expect(a.simP5 as number).toBeLessThanOrEqual(a.simP50 as number);
    expect(a.simP50 as number).toBeLessThanOrEqual(a.simP95 as number);
  });

  it("reports totals and win rate from the real trips", () => {
    const r = scoreTrader({ ...base, sims: 10 });
    expect(r.realTotalNet).toBeCloseTo(
      trips.reduce((s, t) => s + t.netPnlUsd, 0),
      9,
    );
    expect(r.allTripsNet).toBeCloseTo(r.realTotalNet, 9);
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

  it("replays partial closes by segment: 99% closed at once + 1% held through a decline is not skill", () => {
    // Steady 5%/h decline. Long, close 99% after 1 min, hold the last 1% for 24 h. A whole-trip replay
    // would hold 100% for 24 h in the control (−70%) and crown this trader; segment replay ties.
    const decline = (_s: string, t: number) => 100 * Math.exp((-0.05 * t) / HOUR);
    const real = Array.from({ length: 20 }, (_, i) => {
      const sym = `S${i}`;
      const t0 = i * HOUR;
      const { trips: built } = buildRoundTrips([
        fillAt(decline, sym, t0, "buy", 10),
        fillAt(decline, sym, t0 + MIN, "sell", 9.9),
        fillAt(decline, sym, t0 + DAY, "sell", 0.1),
      ]);
      return built[0] as RoundTrip;
    });
    expect(real[0]?.segments).toHaveLength(2);
    const r = scoreTrader({
      trips: real,
      priceAt: decline,
      periodStartMs: 0,
      periodEndMs: 3 * DAY,
      sims: 300,
      seed: 5,
    });
    expect(r.verdict).not.toBe("likely-skill");
    expect(r.verdict).toBe("cant-tell");
    expect(r.percentile).toBeCloseTo(0.5, 12);
  });

  it("below minTrips the verdict is not-enough-trades", () => {
    const r = scoreTrader({ ...base, trips: trips.slice(0, 5), sims: 50 });
    expect(r.verdict).toBe("not-enough-trades");
    expect(r.percentile).toBeNull();
  });

  it("no trips gives not-enough-trades and null statistics", () => {
    const r = scoreTrader({ ...base, trips: [], minTrips: 0 });
    expect(r.verdict).toBe("not-enough-trades");
    expect(r.percentile).toBeNull();
    expect(r.winRate).toBeNull();
  });

  it("no prices at all gives insufficient-data, never likely-skill", () => {
    const r = scoreTrader({ ...base, priceAt: () => null, sims: 100 });
    expect(r.verdict).toBe("insufficient-data");
    expect(r.percentile).toBeNull();
    expect(r.ineligibleNoPrice).toBe(20);
  });

  it("holds longer than the period give insufficient-data", () => {
    const long = trips.map((t) => ({
      ...t,
      holdMs: 3 * DAY,
      segments: [{ ...t.segments[0], closeOffsetMs: 3 * DAY }],
    }));
    const r = scoreTrader({ ...base, trips: long as RoundTrip[], sims: 100 });
    expect(r.verdict).toBe("insufficient-data");
    expect(r.ineligibleTooLong).toBe(20);
  });

  it("prices only around the real trades cannot manufacture skill", () => {
    // Prices exist only in the first hour of a day; a profitable trader trades there. Controls almost
    // never find prices, so sims are invalid instead of counting as zero PnL.
    const rising = (_s: string, t: number) => (t < HOUR ? 100 + t / MIN : null);
    const real = Array.from({ length: 20 }, (_, i) =>
      trip(rising, "BTC", "long", i * 2 * MIN, 5 * MIN, 1000),
    );
    expect(real.every((t) => t.netPnlUsd > 0)).toBe(true);
    const r = scoreTrader({
      trips: real,
      priceAt: rising,
      periodStartMs: 0,
      periodEndMs: DAY,
      sims: 200,
      seed: 6,
    });
    expect(r.eligibleTrips).toBe(20);
    expect(r.validSims).toBeLessThan(160);
    expect(r.verdict).toBe("insufficient-data");
    expect(r.percentile).toBeNull();
  });

  it("redraws controls that hit a price gap and excludes ineligible trips from the real total", () => {
    // No prices in the second half of the period; real trips sit in the first half.
    const half = (s: string, t: number) => (t < DAY ? priceAt(s, t) : null);
    const early = trips.filter((t) => t.closeTs < DAY);
    const eth = { ...(trips[0] as RoundTrip), symbol: "ETH", netPnlUsd: 1e6 };
    const gappy = (s: string, t: number) => (s === "ETH" ? null : half(s, t));
    const r = scoreTrader({ ...base, trips: [...early, eth], priceAt: gappy, sims: 200, minTrips: 5 });
    expect(r.ineligibleNoPrice).toBe(1);
    expect(r.eligibleTrips).toBe(early.length);
    expect(r.realTotalNet).toBeCloseTo(
      early.reduce((s, t) => s + t.netPnlUsd, 0),
      9,
    );
    expect(r.redraws).toBeGreaterThan(0);
    expect(r.validSims).toBe(200);
    expect(r.percentile).not.toBeNull();
    expect(r.verdict).not.toBe("insufficient-data");
  });

  it("non-finite prices count as missing", () => {
    expect(scoreTrader({ ...base, priceAt: () => Number.NaN, sims: 20 }).verdict).toBe("insufficient-data");
    expect(scoreTrader({ ...base, priceAt: () => Number.POSITIVE_INFINITY, sims: 20 }).verdict).toBe(
      "insufficient-data",
    );
  });

  it("a non-finite control total gives insufficient-data", () => {
    // Finite inputs whose replayed PnL overflows to Infinity.
    const huge = (_s: string, t: number) => (t < HOUR ? 1 : 1e10);
    const real = Array.from({ length: 20 }, (_, i) => ({
      ...trip(() => 1, "BTC", "long", i * MIN, HOUR, 1e300),
    }));
    const r = scoreTrader({
      trips: real,
      priceAt: huge,
      periodStartMs: 0,
      periodEndMs: DAY,
      sims: 50,
      seed: 7,
    });
    expect(r.verdict).toBe("insufficient-data");
    expect(r.percentile).toBeNull();
  });

  it("rejects malformed inputs", () => {
    expect(() => scoreTrader({ ...base, periodEndMs: 0 })).toThrow(RangeError);
    expect(() => scoreTrader({ ...base, sims: 0 })).toThrow(RangeError);
    expect(() => scoreTrader({ ...base, takerFee: -1 })).toThrow(RangeError);
    const t0 = trips[0] as RoundTrip;
    for (const bad of [
      { ...t0, notionalUsd: 0 },
      { ...t0, notionalUsd: Number.POSITIVE_INFINITY },
      { ...t0, holdMs: Number.POSITIVE_INFINITY },
      { ...t0, netPnlUsd: Number.NaN },
      { ...t0, segments: [] },
      { ...t0, segments: [{ openOffsetMs: 0, closeOffsetMs: t0.holdMs, notionalUsd: Number.NaN }] },
      { ...t0, segments: [{ openOffsetMs: 0, closeOffsetMs: t0.holdMs + 1, notionalUsd: 1 }] },
    ]) {
      expect(() => scoreTrader({ ...base, trips: [bad] })).toThrow(RangeError);
    }
  });
});

describe("scoreTrader false-positive rate (SC-002)", () => {
  const days = 14;
  const period = days * DAY;
  const priceAt = randomWalk(2026, days * 24 * 60);

  function falsePositives(makeTrip: (rand: () => number, j: number) => RoundTrip): {
    rate: number;
    mean: number;
  } {
    const rand = mulberry32(12345);
    const traders = 200;
    let likelySkill = 0;
    let percentileSum = 0;
    for (let k = 0; k < traders; k++) {
      const trips = Array.from({ length: 30 }, (_, j) => makeTrip(rand, j));
      const r = scoreTrader({
        trips,
        priceAt,
        periodStartMs: 0,
        periodEndMs: period,
        sims: 300,
        seed: k + 1,
      });
      expect(r.percentile).not.toBeNull();
      if (r.verdict === "likely-skill") likelySkill++;
      percentileSum += r.percentile as number;
    }
    return { rate: likelySkill / traders, mean: percentileSum / traders };
  }

  it("random-entry traders are labelled likely-skill at most 10% of the time", () => {
    const { rate, mean } = falsePositives((rand) => {
      const hold = (5 + Math.floor(rand() * 715)) * MIN; // 5 min .. 12 h
      const open = rand() * (period - hold);
      const notional = 100 + rand() * 9900;
      return trip(priceAt, "SOL", rand() < 0.5 ? "long" : "short", open, hold, notional);
    });
    expect(rate).toBeLessThanOrEqual(0.1);
    // Under the null the percentile is ~uniform: mean near 0.5.
    expect(mean).toBeGreaterThan(0.4);
    expect(mean).toBeLessThan(0.6);
  });

  it("same with random scale-ins and partial closes", () => {
    const { rate, mean } = falsePositives((rand, j) => scaledTrip(priceAt, rand, `S${j}`, period));
    expect(rate).toBeLessThanOrEqual(0.1);
    expect(mean).toBeGreaterThan(0.4);
    expect(mean).toBeLessThan(0.6);
  });
});

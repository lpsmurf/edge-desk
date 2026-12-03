import { describe, expect, it } from "vitest";
import { fillStats, makePriceAt, pool, type Row, scoreOne, sortRows, toCoreFill } from "./leaderboard.js";

const venueFill = (over = {}) => ({
  ts: 1000,
  symbol: "SOL",
  side: "sell" as const,
  baseQty: 2,
  priceUsd: 80,
  feeUsd: -0.01,
  realizedPnlUsd: 0,
  isLiquidation: true,
  tradeId: "t1",
  positionAfter: -2,
  maker: true,
  ...over,
});

describe("toCoreFill", () => {
  it("keeps side, qty, price, liquidation, id; drops venue-only fields; fee >= 0", () => {
    expect(toCoreFill(venueFill())).toEqual({
      ts: 1000,
      symbol: "SOL",
      side: "sell",
      baseQty: 2,
      priceUsd: 80,
      feeUsd: 0,
      isLiquidation: true,
      tradeId: "t1",
    });
    expect(toCoreFill(venueFill({ feeUsd: 0.5 })).feeUsd).toBe(0.5);
  });
});

const row = (authority: string, verdict: Row["verdict"], percentile: number | null, netPnlUsd = 0): Row => ({
  authority,
  trips: 20,
  eligibleTrips: 20,
  netPnlUsd,
  winRate: 0.5,
  percentile,
  verdict,
  openPositions: 0,
  capped: false,
});

describe("sortRows", () => {
  it("orders by verdict rank then percentile", () => {
    const sorted = sortRows([
      row("e", "not-enough-trades", null),
      row("c", "cant-tell", 0.5),
      row("a", "likely-skill", 0.96),
      row("x", "error", null),
      row("b", "likely-skill", 0.99),
      row("d", "likely-luck", 0.1),
      row("i", "insufficient-data", null),
      row("m", "maybe-skill", 0.8),
    ]);
    expect(sorted.map((r) => r.authority)).toEqual(["b", "a", "m", "c", "d", "i", "e", "x"]);
  });
});

describe("makePriceAt", () => {
  const p = makePriceAt(
    new Map([
      [
        "SOL",
        [
          { t: 60_000, o: 1 },
          { t: 120_000, o: 2 },
        ],
      ],
    ]),
  );
  it("uses the open of the first candle at or after ts", () => {
    expect(p("SOL", 60_000)).toBe(1);
    expect(p("SOL", 60_001)).toBe(2);
    expect(p("SOL", 120_001)).toBeNull();
    expect(p("BTC", 0)).toBeNull();
  });
});

describe("scoreOne / pool", () => {
  it("turns a failing trader into an error row", async () => {
    const r = await scoreOne(
      "A",
      { fills: () => Promise.reject(new Error("boom")), openCount: async () => 0, priceAt: () => 1 },
      { fromMs: 0, toMs: 1000, sims: 5, seed: 1, minTrades: 15 },
    );
    expect(r).toMatchObject({ verdict: "error", error: "boom" });
  });
  it("scores a trader with too few trips", async () => {
    const r = await scoreOne(
      "A",
      {
        fills: async () => ({ fills: [venueFill()], complete: true, oldestTs: 1000, pages: 1 }),
        openCount: async () => 1,
        priceAt: () => 1,
      },
      { fromMs: 0, toMs: 1000, sims: 5, seed: 1, minTrades: 15 },
    );
    expect(r).toMatchObject({ verdict: "not-enough-trades", trips: 0, openPositions: 1 });
  });
  it("does not rank an incomplete history", async () => {
    const r = await scoreOne(
      "A",
      {
        fills: async () => ({ fills: [venueFill()], complete: false, oldestTs: 5, pages: 30 }),
        openCount: async () => 0,
        priceAt: () => 1,
      },
      { fromMs: 0, toMs: 1000, sims: 5, seed: 1, minTrades: 15 },
    );
    expect(r).toMatchObject({ verdict: "history-too-long", capped: true });
  });
  it("pool bounds concurrency", async () => {
    let cur = 0,
      max = 0;
    await pool([1, 2, 3, 4, 5], 2, async () => {
      cur++;
      max = Math.max(max, cur);
      await new Promise((r) => setTimeout(r, 5));
      cur--;
    });
    expect(max).toBe(2);
  });
});

describe("fillStats", () => {
  const f = (maker: boolean, notional: number, fee: number) =>
    venueFill({ maker, baseQty: 1, priceUsd: notional, feeUsd: fee });
  it("weights maker share by notional", () => {
    expect(fillStats([f(true, 300, 0), f(false, 100, 0.03)]).makerShare).toBeCloseTo(0.75);
    expect(fillStats([]).makerShare).toBeNull();
  });
  it("uses the median taker fee rate, only with enough taker fills", () => {
    const takers = [1, 2, 3, 4, 5].map((i) => f(false, 100, i * 0.01));
    expect(fillStats(takers).takerFeeRate).toBeCloseTo(0.0003);
    expect(fillStats(takers.slice(0, 4)).takerFeeRate).toBeNull();
  });
});

describe("scoreOne maker-heavy and fee", () => {
  const deps = (maker: boolean) => ({
    fills: async () => ({ fills: [venueFill({ maker })], complete: true, oldestTs: 1, pages: 1 }),
    openCount: async () => 0,
    priceAt: () => 1,
  });
  it("flags maker-heavy rows", async () => {
    const p = { fromMs: 0, toMs: 1000, sims: 5, seed: 1, minTrades: 15 };
    expect((await scoreOne("A", deps(true), p)).makerHeavy).toBe(true);
    expect((await scoreOne("A", deps(false), p)).makerHeavy).toBe(false);
  });
});

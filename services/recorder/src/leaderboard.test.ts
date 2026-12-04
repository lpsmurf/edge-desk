import { describe, expect, it } from "vitest";
import {
  fillStats,
  makePriceAt,
  pool,
  type Row,
  scoreOne,
  sortRows,
  toCoreFill,
  windowedCoreFills,
} from "./leaderboard.js";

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
  boundaryExcluded: 0,
  netPnlUsd,
  winRate: 0.5,
  percentile,
  verdict,
  openPositions: 0,
  capped: false,
  makerShare: null,
  makerHeavy: false,
  takerFeeRate: null,
  controlFeeBps: 3.5,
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
  it("returns null across a candle gap instead of a much later price", () => {
    const gap = makePriceAt(
      new Map([
        [
          "SOL",
          [
            { t: 0, o: 100 },
            { t: 3_600_000, o: 200 },
          ],
        ],
      ]),
    );
    expect(gap("SOL", 0)).toBe(100);
    expect(gap("SOL", 60_000)).toBeNull();
    expect(gap("SOL", 3_540_000)).toBeNull();
    expect(gap("SOL", 3_600_000)).toBe(200);
  });
});

describe("makePriceAt exact minute", () => {
  it("does not return the next candle when the target minute is missing", () => {
    const p = makePriceAt(
      new Map([
        [
          "SOL",
          [
            { t: 0, o: 1 },
            { t: 120_000, o: 2 },
          ],
        ],
      ]),
    );
    expect(p("SOL", 60_000)).toBeNull();
  });
});

describe("window boundary inventory", () => {
  const f = (ts: number, side: "buy" | "sell", qty: number, price: number, positionAfter: number) =>
    venueFill({
      ts,
      side,
      baseQty: qty,
      priceUsd: price,
      positionAfter,
      feeUsd: 0,
      maker: false,
      isLiquidation: false,
      tradeId: `t${ts}`,
    });
  const run = (fills: ReturnType<typeof f>[]) =>
    scoreOne(
      "A",
      {
        fills: async () => ({ fills, complete: true, oldestTs: 1, pages: 1 }),
        openCount: async () => 0,
        priceAt: (_s, ts) => 100 + ((ts / 1000) % 7),
      },
      { fromMs: 0, toMs: 100_000, sims: 50, seed: 1, minTrades: 1 },
    );
  it("does not turn a close of pre-window inventory plus a new open into a trip", async () => {
    // Newest first, as the API returns: sell closes a pre-window long, then a new long opens.
    const r = await run([f(2000, "buy", 1, 100, 1), f(1000, "sell", 1, 110, 0)]);
    expect(r).toMatchObject({
      trips: 0,
      boundaryExcluded: 1,
      verdict: "not-enough-trades",
      percentile: null,
    });
  });
  it("keeps the opening remainder of a fill that flips pre-window inventory", () => {
    const { fills, boundaryExcluded } = windowedCoreFills([
      f(2000, "buy", 1, 100, 0),
      f(1000, "sell", 2, 110, -1),
    ]);
    expect(boundaryExcluded).toBe(1);
    expect(fills.map((x) => [x.side, x.baseQty])).toEqual([
      ["sell", 1],
      ["buy", 1],
    ]);
  });
  it("drops fills inside pre-window inventory that never goes flat", () => {
    expect(windowedCoreFills([f(1000, "buy", 1, 100, 3)])).toEqual({ fills: [], boundaryExcluded: 0 });
  });
  it("leaves a flat start unchanged", async () => {
    const r = await run([f(2000, "sell", 1, 110, 0), f(1000, "buy", 1, 100, 1)]);
    expect(r).toMatchObject({ trips: 1, boundaryExcluded: 0, netPnlUsd: 10 });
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

describe("control fee", () => {
  // 30 free round trips plus 5 tiny open taker fills (other symbol) that set the measured rate only.
  const trips = (rate: number) => [
    ...Array.from({ length: 30 }, (_, i) => [
      venueFill({
        ts: 1000 + i * 2000,
        side: "buy",
        baseQty: 1,
        priceUsd: 100,
        feeUsd: 0,
        maker: true,
        isLiquidation: false,
        tradeId: `b${i}`,
        positionAfter: 1,
      }),
      venueFill({
        ts: 2000 + i * 2000,
        side: "sell",
        baseQty: 1,
        priceUsd: 100.5,
        feeUsd: 0,
        maker: true,
        isLiquidation: false,
        tradeId: `s${i}`,
        positionAfter: 0,
      }),
    ]).flat(),
    ...Array.from({ length: 5 }, (_, i) =>
      venueFill({
        ts: 500 + i,
        symbol: "ETH",
        side: "buy",
        baseQty: 0.01,
        priceUsd: 100,
        feeUsd: rate,
        maker: false,
        isLiquidation: false,
        tradeId: `x${i}`,
        positionAfter: 0.01 * (i + 1),
      }),
    ),
  ];
  const run = (rate: number) =>
    scoreOne(
      "A",
      {
        fills: async () => ({ fills: trips(rate), complete: true, oldestTs: 1, pages: 1 }),
        openCount: async () => 0,
        priceAt: (_s, ts) => 100 + ((ts / 1000) % 7),
      },
      { fromMs: 0, toMs: 100_000, sims: 200, seed: 1, minTrades: 15 },
    );
  it("passes the measured fee to the control", async () => {
    const hi = await run(0.01);
    const lo = await run(0.0004);
    expect(hi.controlFeeBps).toBeCloseTo((hi.takerFeeRate as number) * 1e4);
    expect(hi.controlFeeBps).toBeGreaterThan(lo.controlFeeBps);
    expect(hi.percentile).not.toBe(lo.percentile);
  });
  it("floors a zero measured fee at the published rate", async () => {
    const zero = await run(0);
    expect(zero.takerFeeRate).toBe(0);
    expect(zero.controlFeeBps).toBeCloseTo(3.5);
  });
  it("treats makerShare exactly 0.5 as maker-heavy", async () => {
    const r = await scoreOne(
      "A",
      {
        fills: async () => ({
          fills: [
            venueFill({ maker: true, baseQty: 1, priceUsd: 100 }),
            venueFill({ maker: false, baseQty: 1, priceUsd: 100 }),
          ],
          complete: true,
          oldestTs: 1,
          pages: 1,
        }),
        openCount: async () => 0,
        priceAt: () => 1,
      },
      { fromMs: 0, toMs: 1000, sims: 5, seed: 1, minTrades: 15 },
    );
    expect(r.makerShare).toBe(0.5);
    expect(r.makerHeavy).toBe(true);
  });
});

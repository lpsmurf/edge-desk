import { describe, expect, it } from "vitest";
import { buildRoundTrips, type Fill } from "./roundtrips.js";

let id = 0;
function fill(
  ts: number,
  side: "buy" | "sell",
  baseQty: number,
  priceUsd: number,
  extra: Partial<Fill> = {},
): Fill {
  id++;
  return {
    ts,
    symbol: "SOL",
    side,
    baseQty,
    priceUsd,
    feeUsd: 0,
    isLiquidation: false,
    tradeId: `t${id}`,
    ...extra,
  };
}

describe("buildRoundTrips", () => {
  it("simple long", () => {
    const { trips, open } = buildRoundTrips([fill(1000, "buy", 2, 100), fill(5000, "sell", 2, 110)]);
    expect(open).toEqual([]);
    expect(trips).toEqual([
      {
        symbol: "SOL",
        direction: "long",
        openTs: 1000,
        closeTs: 5000,
        holdMs: 4000,
        notionalUsd: 200,
        entryVwap: 100,
        exitVwap: 110,
        pnlUsd: 20,
        feesUsd: 0,
        netPnlUsd: 20,
        liquidated: false,
        segments: [{ openOffsetMs: 0, closeOffsetMs: 4000, notionalUsd: 200 }],
      },
    ]);
  });

  it("simple short profits when price falls", () => {
    const { trips } = buildRoundTrips([fill(0, "sell", 1, 100), fill(10, "buy", 1, 90)]);
    expect(trips[0]?.direction).toBe("short");
    expect(trips[0]?.pnlUsd).toBeCloseTo(10, 12);
  });

  it("partial closes realize FIFO and the trip closes only when flat", () => {
    const { trips, open } = buildRoundTrips([
      fill(0, "buy", 1, 100),
      fill(1, "buy", 1, 120),
      fill(2, "sell", 1.5, 130), // closes lot@100 fully (+30) and half of lot@120 (+5)
    ]);
    expect(trips).toEqual([]);
    expect(open).toHaveLength(1);
    expect(open[0]?.baseQty).toBeCloseTo(0.5, 12);
    expect(open[0]?.entryVwap).toBeCloseTo(120, 12);
    expect(open[0]?.realizedPnlUsd).toBeCloseTo(35, 12);

    const r = buildRoundTrips([
      fill(0, "buy", 1, 100),
      fill(1, "buy", 1, 120),
      fill(2, "sell", 1.5, 130),
      fill(3, "sell", 0.5, 100), // closes remaining 0.5@120 (−10)
    ]);
    expect(r.open).toEqual([]);
    const t = r.trips[0];
    expect(t?.pnlUsd).toBeCloseTo(25, 12);
    expect(t?.notionalUsd).toBeCloseTo(220, 12);
    expect(t?.entryVwap).toBeCloseTo(110, 12);
    expect(t?.exitVwap).toBeCloseTo((1.5 * 130 + 0.5 * 100) / 2, 12);
    expect(t?.holdMs).toBe(3);
    // FIFO pieces: lot@100 opened at 0 closed at 2; lot@120 split, half closed at 2, half at 3.
    expect(t?.segments).toEqual([
      { openOffsetMs: 0, closeOffsetMs: 2, notionalUsd: 100 },
      { openOffsetMs: 1, closeOffsetMs: 2, notionalUsd: 60 },
      { openOffsetMs: 1, closeOffsetMs: 3, notionalUsd: 60 },
    ]);
  });

  it("flip splits the fill into close + new open, fee pro rata", () => {
    const { trips, open } = buildRoundTrips([
      fill(0, "buy", 1, 100, { feeUsd: 1 }),
      fill(10, "sell", 3, 110, { feeUsd: 3 }), // 1 closes the long, 2 open a short
      fill(20, "buy", 2, 100, { feeUsd: 2 }),
    ]);
    expect(open).toEqual([]);
    expect(trips).toHaveLength(2);
    const [long, short] = trips;
    expect(long?.direction).toBe("long");
    expect(long?.pnlUsd).toBeCloseTo(10, 12);
    expect(long?.feesUsd).toBeCloseTo(2, 12);
    expect(long?.netPnlUsd).toBeCloseTo(8, 12);
    expect(short?.direction).toBe("short");
    expect(short?.openTs).toBe(10);
    expect(short?.notionalUsd).toBeCloseTo(220, 12);
    expect(short?.pnlUsd).toBeCloseTo(20, 12);
    expect(short?.feesUsd).toBeCloseTo(4, 12);
    expect(short?.netPnlUsd).toBeCloseTo(16, 12);
    expect(long?.segments).toEqual([{ openOffsetMs: 0, closeOffsetMs: 10, notionalUsd: 100 }]);
    expect(short?.segments).toEqual([{ openOffsetMs: 0, closeOffsetMs: 10, notionalUsd: 220 }]);
  });

  it("fees from opening, scale-in and closing fills are all charged", () => {
    const { trips } = buildRoundTrips([
      fill(0, "buy", 1, 100, { feeUsd: 0.05 }),
      fill(1, "buy", 1, 100, { feeUsd: 0.05 }),
      fill(2, "sell", 2, 101, { feeUsd: 0.1 }),
    ]);
    expect(trips[0]?.pnlUsd).toBeCloseTo(2, 12);
    expect(trips[0]?.feesUsd).toBeCloseTo(0.2, 12);
    expect(trips[0]?.netPnlUsd).toBeCloseTo(1.8, 12);
  });

  it("flags liquidations", () => {
    const { trips } = buildRoundTrips([
      fill(0, "buy", 1, 100),
      fill(1, "sell", 1, 80, { isLiquidation: true }),
    ]);
    expect(trips[0]?.liquidated).toBe(true);
    expect(trips[0]?.pnlUsd).toBeCloseTo(-20, 12);
  });

  it("tracks symbols independently and sorts unsorted input", () => {
    const { trips, open } = buildRoundTrips([
      fill(30, "sell", 1, 50, { symbol: "ETH" }),
      fill(0, "buy", 1, 40, { symbol: "ETH" }),
      fill(5, "sell", 2, 10, { symbol: "BTC" }),
      fill(20, "buy", 2, 9, { symbol: "BTC" }),
      fill(25, "buy", 1, 7, { symbol: "SOL" }),
    ]);
    expect(trips.map((t) => [t.symbol, t.direction, t.pnlUsd])).toEqual([
      ["BTC", "short", 2],
      ["ETH", "long", 10],
    ]);
    expect(open.map((o) => o.symbol)).toEqual(["SOL"]);
  });

  it("treats float residue as flat", () => {
    const { trips, open } = buildRoundTrips([
      fill(0, "buy", 0.1, 100),
      fill(1, "buy", 0.2, 100),
      fill(2, "sell", 0.3, 100),
    ]);
    expect(open).toEqual([]);
    expect(trips).toHaveLength(1);
  });

  it("rejects malformed fills", () => {
    expect(() => buildRoundTrips([fill(0, "buy", 0, 100)])).toThrow(RangeError);
    expect(() => buildRoundTrips([fill(0, "buy", 1, -1)])).toThrow(RangeError);
    expect(() => buildRoundTrips([fill(0, "buy", 1, 100, { feeUsd: -1 })])).toThrow(RangeError);
    expect(() => buildRoundTrips([fill(Number.NaN, "buy", 1, 100)])).toThrow(RangeError);
  });
});

import { parseUpDown } from "@edge-desk/venue-polymarket";
import { describe, expect, it } from "vitest";
import { buildReport, followPolymarket, type PairedMarket, pairRows } from "./crypto-vs-polymarket-lib.js";

const OPEN = 1_796_191_200;
const CLOSE = OPEN + 3600;
const market = (over: Partial<PairedMarket> = {}): PairedMarket => ({
  asset: "btc",
  ticker: "WXBTC60M-T1-60",
  openTs: OPEN,
  closeTs: CLOSE,
  yesWon: true,
  pmUpWon: true,
  pmVolumeUsd: 1000,
  worldYes: [
    { ts: OPEN + 300, bid: 0.4, ask: 0.5 },
    { ts: OPEN + 600, bid: 0.45, ask: 0.55 },
    { ts: CLOSE - 30, bid: 0.9, ask: 0.95 },
  ],
  worldNo: [
    { ts: OPEN + 300, bid: 0.5, ask: 0.6 },
    { ts: OPEN + 600, bid: 0.45, ask: 0.55 },
  ],
  pm: [
    { t: OPEN + 280, p: 0.6 },
    { t: OPEN + 500, p: 0.5 },
  ],
  ...over,
});

describe("pairRows", () => {
  it("pairs each quoted World row with the latest Polymarket point within the lag, skipping the TWAP minute", () => {
    const pairs = pairRows(market(), 60);
    // OPEN+300 pairs with OPEN+280; OPEN+600's latest point (OPEN+500) is 100 s old; CLOSE-30 is in the TWAP minute.
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ ts: OPEN + 300, pm: 0.6, worldMid: 0.45, worldNoAsk: 0.6, yes: 1 });
    expect(pairRows(market(), 120)).toHaveLength(2);
  });
  it("never uses a Polymarket point from after the World row", () => {
    const pairs = pairRows(market({ pm: [{ t: OPEN + 301, p: 0.9 }] }), 600);
    expect(pairs.map((x) => x.ts)).toEqual([OPEN + 600]);
  });
});

describe("followPolymarket", () => {
  it("buys YES at World's ask when Polymarket is higher, and NO at World's NO ask when lower; one trade per market", () => {
    const up = new Map([["a", pairRows(market(), 60)]]);
    // pm 0.6 vs ask 0.5: buy YES at 0.5, YES won: +0.5.
    expect(followPolymarket(up, 0.05)).toMatchObject({
      trades: 1,
      wins: 1,
      pnlPerContract: 0.5,
      avgEntry: 0.5,
    });
    // threshold above the gap: no trade.
    expect(followPolymarket(up, 0.2).trades).toBe(0);
    const down = new Map([["b", pairRows(market({ yesWon: true, pm: [{ t: OPEN + 280, p: 0.3 }] }), 60)]]);
    // pm 0.3 vs bid 0.4: buy NO at 0.6, YES won: -0.6.
    const r = followPolymarket(down, 0.05);
    expect(r.trades).toBe(1);
    expect(r.pnlPerContract).toBeCloseTo(-0.6, 10);
  });
});

describe("buildReport", () => {
  it("counts settlement mismatches and splits by asset", () => {
    const r = buildReport(
      [market(), market({ asset: "eth", ticker: "WXETH60M-T1-60", pmUpWon: false })],
      { interval: "1h", days: 1, maxLagS: 60, nowIso: "2026-12-08T00:00:00Z" },
      { noPolymarket: 0, noWorldRows: 0, fetchErrors: 0 },
    );
    expect(r.overall.markets).toBe(2);
    expect(r.overall.settlementMismatches).toBe(1);
    expect(Object.keys(r.byAsset)).toEqual(["btc", "eth"]);
    expect(r.overall.follow.map((e) => e.threshold)).toEqual([0.02, 0.05, 0.1]);
  });
});

describe("parseUpDown", () => {
  const ev = (m: Record<string, unknown>) => ({
    markets: [
      {
        outcomes: '["Up", "Down"]',
        clobTokenIds: '["111", "222"]',
        outcomePrices: '["0", "1"]',
        closed: true,
        eventStartTime: "2026-12-02T06:00:00Z",
        endDate: "2026-12-02T07:00:00Z",
        volume: "18961.9",
        ...m,
      },
    ],
  });
  it("reads tokens, settlement and times", () => {
    expect(parseUpDown(ev({}), "btc-updown-1h-1796191200")).toMatchObject({
      upToken: "111",
      downToken: "222",
      upWon: false,
      closed: true,
      startTs: 1796191200,
      endTs: 1796194800,
      volumeUsd: 18961.9,
    });
  });
  it("leaves an open or ambiguous market unresolved and rejects other shapes", () => {
    expect(parseUpDown(ev({ closed: false }), "x").upWon).toBeNull();
    expect(parseUpDown(ev({ outcomePrices: '["0.5", "0.5"]' }), "x").upWon).toBeNull();
    expect(() => parseUpDown(ev({ outcomes: '["Yes", "No"]' }), "x")).toThrow(/Up\/Down/);
    expect(() => parseUpDown({ markets: [] }, "x")).toThrow(/no market/);
  });
});

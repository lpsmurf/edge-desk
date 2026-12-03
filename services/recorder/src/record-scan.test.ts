import { readFileSync } from "node:fs";
import type { Market } from "@edge-desk/core";
import type { MarketSnapshot } from "@edge-desk/venue-phoenix";
import {
  normaliseEvent,
  type WorldEventsResponse,
  type WorldOrderbookResponse,
} from "@edge-desk/venue-world";
import { describe, expect, it } from "vitest";
import { runScan } from "./record-scan.js";
import { ScanError } from "./run-scan.js";

const fx = <T>(name: string): T =>
  JSON.parse(
    readFileSync(new URL(`../../../packages/venue-world/src/fixtures/${name}.json`, import.meta.url), "utf8"),
  ) as T;

const btcMarket = (): Market => {
  const m = fx<WorldEventsResponse>("events-updown-open-price").events.flatMap(normaliseEvent)[0];
  if (!m) throw new Error("fixture has no market");
  const now = Date.now();
  return {
    ...m,
    status: "active",
    openTime: new Date(now - 60_000).toISOString(),
    closeTime: new Date(now + 3_600_000).toISOString(),
  };
};

const snapshot = (symbol: string): MarketSnapshot => ({
  symbol,
  markPrice: 100_000,
  indexPrice: 100_000,
  fundingRate: 0,
  source: "phoenix",
  fetchedAt: new Date().toISOString(),
});

describe("record runScan (canonical scan + captured reads)", () => {
  it("returns the markets, quotes and Phoenix marks the canonical scan read", async () => {
    const market = btcMarket();
    const scan = await runScan(
      { series: ["A"] },
      {
        world: {
          listActiveMarkets: async () => ({
            markets: [market, { ...market, ticker: "CLOSED", status: "closed" }],
            issues: [],
            skipped: 0,
            skipReason: null,
          }),
          getOrderbook: async () => fx<WorldOrderbookResponse>("orderbook-both-sides"),
        },
        phoenix: {
          getMarketSnapshot: async (asset) => snapshot(asset),
          getRecentCandles: async () => {
            throw new Error("no candles");
          },
        },
      },
    );
    expect(scan.dataMode).toBe("live");
    expect(scan.world.markets.map((m) => m.ticker)).toEqual([market.ticker]);
    expect(scan.world.quotes).toHaveLength(2);
    expect(scan.refs.get(market.asset as string)?.snapshot.markPrice).toBe(100_000);
    expect(scan.ideas.length).toBeGreaterThan(0);
    expect(scan.nowMs).toBeGreaterThan(0);
  });

  it("propagates ScanError when every World series failed", async () => {
    const err = await runScan(
      { series: ["A"] },
      {
        world: {
          listActiveMarkets: async () => {
            throw new Error("down");
          },
          getOrderbook: async () => {
            throw new Error("unused");
          },
        },
        phoenix: {
          getMarketSnapshot: async (asset) => snapshot(asset),
          getRecentCandles: async () => [],
        },
      },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ScanError);
  });
});

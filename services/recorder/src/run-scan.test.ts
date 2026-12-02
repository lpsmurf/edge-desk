import { readFileSync } from "node:fs";
import type { Market } from "@edge-desk/core";
import {
  normaliseEvent,
  type WorldEventsResponse,
  type WorldOrderbookResponse,
} from "@edge-desk/venue-world";
import { describe, expect, it } from "vitest";
import { runScan, type ScanDeps, ScanError, scanCoverage } from "./run-scan.js";

const fx = <T>(name: string): T =>
  JSON.parse(
    readFileSync(new URL(`../../../packages/venue-world/src/fixtures/${name}.json`, import.meta.url), "utf8"),
  ) as T;

/** One active BTC market from the fixtures, its window moved to now. */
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

const failingPhoenix: NonNullable<ScanDeps["phoenix"]> = {
  getMarketSnapshot: async () => {
    throw new Error("phoenix down");
  },
  getRecentCandles: async () => [],
};

describe("scanCoverage", () => {
  it("reports partial failure without throwing", () => {
    const c = scanCoverage(["A", "B"], [{ series: "B", error: "boom" }]);
    expect(c).toEqual({ series: ["A", "B"], ok: ["A"], failed: [{ series: "B", error: "boom" }] });
  });
});

describe("runScan (fake clients)", () => {
  it("throws ScanError with coverage when every World series fails", async () => {
    const world: NonNullable<ScanDeps["world"]> = {
      listActiveMarkets: async (s) => {
        throw new Error(`no ${s}`);
      },
      getOrderbook: async () => {
        throw new Error("unused");
      },
    };
    const err = await runScan({ series: ["A", "B"] }, { world, phoenix: failingPhoenix }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ScanError);
    expect((err as ScanError).coverage).toEqual({
      series: ["A", "B"],
      ok: [],
      failed: [
        { series: "A", error: "no A" },
        { series: "B", error: "no B" },
      ],
    });
  });

  it("fills coverage.failed and errors on partial failure", async () => {
    const market = btcMarket();
    const world: NonNullable<ScanDeps["world"]> = {
      listActiveMarkets: async (s) => {
        if (s === "BAD") throw new Error("HTTP 500");
        return [market];
      },
      getOrderbook: async () => fx<WorldOrderbookResponse>("orderbook-both-sides"),
    };
    const env = await runScan({ series: ["GOOD", "BAD"] }, { world, phoenix: failingPhoenix });
    expect(env.dataMode).toBe("live");
    expect(env.coverage).toEqual({
      series: ["GOOD", "BAD"],
      ok: ["GOOD"],
      failed: [{ series: "BAD", error: "HTTP 500" }],
    });
    expect(env.errors).toEqual([{ source: "phoenix", asset: market.asset, error: "phoenix down" }]);
    expect(env.ideas.length).toBeGreaterThan(0);
    expect(env.ideas.every((i) => i.fairProbability === null)).toBe(true);
  });

  it("records a stalled Phoenix read as an error once the scan deadline passes", async () => {
    const market = btcMarket();
    const world: NonNullable<ScanDeps["world"]> = {
      listActiveMarkets: async () => [market],
      getOrderbook: async () => fx<WorldOrderbookResponse>("orderbook-both-sides"),
    };
    const never = () => new Promise<never>(() => undefined);
    const env = await runScan(
      { series: ["A"], deadlineMs: 50 },
      { world, phoenix: { getMarketSnapshot: never, getRecentCandles: never } },
    );
    expect(env.errors).toEqual([
      { source: "phoenix", asset: market.asset, error: `Phoenix ${market.asset}: scan deadline exceeded` },
    ]);
  });

  it("threads protocolFeePerContract into the fee breakdown", async () => {
    const market = btcMarket();
    const world: NonNullable<ScanDeps["world"]> = {
      listActiveMarkets: async () => [market],
      getOrderbook: async () => fx<WorldOrderbookResponse>("orderbook-both-sides"),
    };
    const env = await runScan(
      { series: ["A"], protocolFeePerContract: 0.01 },
      { world, phoenix: failingPhoenix },
    );
    const priced = env.ideas.filter((i) => i.price !== null);
    expect(priced.length).toBeGreaterThan(0);
    expect(
      priced.every((i) => i.fees.worldProtocol === 0.01 && !i.fees.unverified.includes("worldProtocol")),
    ).toBe(true);
  });
});

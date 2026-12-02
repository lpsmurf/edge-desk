import { readFileSync } from "node:fs";
import { type Candle, createPhoenixReader, type MarketSnapshot } from "@edge-desk/venue-phoenix";
import {
  createWorldClient,
  normaliseEventsLenient,
  type WorldEvent,
  type WorldEventsResponse,
  type WorldOrderbookResponse,
} from "@edge-desk/venue-world";
import { describe, expect, it } from "vitest";
import { runScan, type ScanDeps, ScanError, scanCoverage } from "./run-scan.js";

const fx = <T>(name: string): T =>
  JSON.parse(
    readFileSync(new URL(`../../../packages/venue-world/src/fixtures/${name}.json`, import.meta.url), "utf8"),
  ) as T;

/** The fixture BTC event with its one market moved to "open now, closes in an hour". */
const btcEvent = (openPrice?: string): WorldEvent => {
  const ev = fx<WorldEventsResponse>("events-updown-open-price").events[0];
  if (!ev?.markets?.[0]) throw new Error("fixture has no market");
  const nowSec = Math.floor(Date.now() / 1000);
  const m = ev.markets[0];
  return {
    ...ev,
    markets: [
      {
        ...m,
        status: "active",
        openTime: nowSec - 60,
        closeTime: nowSec + 3600,
        ...(openPrice === undefined ? {} : { metadata: { ...m.metadata, open_price: openPrice } }),
      },
    ],
  };
};

const worldWith = (event: WorldEvent, fail: string[] = []): NonNullable<ScanDeps["world"]> => ({
  listActiveMarkets: async (s) => {
    if (fail.includes(s)) throw new Error(`no ${s}`);
    return normaliseEventsLenient([event]);
  },
  getOrderbook: async () => fx<WorldOrderbookResponse>("orderbook-both-sides"),
});

const failingPhoenix: NonNullable<ScanDeps["phoenix"]> = {
  getMarketSnapshot: async () => {
    throw new Error("phoenix down");
  },
  getRecentCandles: async () => [],
};

/** 120 final 1-minute candles ending at the current minute, closes near `close`. */
const candles = (close: number): Candle[] => {
  const end = Math.floor(Date.now() / 60_000) * 60_000;
  return Array.from({ length: 120 }, (_, i) => {
    const c = close === 0 ? 0 : close + (i % 5);
    return { t: end - (120 - i) * 60_000, o: c, h: c, l: c, c, isFinal: true };
  });
};

const phoenixWith = (mark: number, close: number): NonNullable<ScanDeps["phoenix"]> => ({
  getMarketSnapshot: async (symbol): Promise<MarketSnapshot> => ({
    symbol,
    markPrice: mark,
    indexPrice: mark,
    fundingRate: 0,
    source: "phoenix",
    fetchedAt: new Date().toISOString(),
  }),
  getRecentCandles: async () => candles(close),
});

/** Fake fetch whose body never arrives; counts calls, aborts and still-open requests. */
function stalledTransport() {
  const stats = { calls: 0, aborted: 0, pending: 0 };
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    stats.calls++;
    stats.pending++;
    let ctrl: ReadableStreamDefaultController | undefined;
    const body = new ReadableStream({
      start(c) {
        ctrl = c;
      },
    });
    init?.signal?.addEventListener(
      "abort",
      () => {
        stats.aborted++;
        stats.pending--;
        ctrl?.error(init.signal?.reason);
      },
      { once: true },
    );
    return new Response(body, { status: 200 });
  }) as unknown as typeof fetch;
  return { stats, fetchImpl };
}

describe("scanCoverage", () => {
  it("reports partial failure without throwing", () => {
    const c = scanCoverage(["A", "B"], [{ series: "B", error: "boom" }]);
    expect(c).toEqual({
      series: ["A", "B"],
      ok: ["A"],
      failed: [{ series: "B", error: "boom" }],
      skippedMarkets: 0,
    });
  });
});

describe("runScan (fake clients)", () => {
  it("throws ScanError with coverage when every World series fails", async () => {
    const err = await runScan(
      { series: ["A", "B"] },
      { world: worldWith(btcEvent(), ["A", "B"]), phoenix: failingPhoenix },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ScanError);
    expect((err as ScanError).coverage).toEqual({
      series: ["A", "B"],
      ok: [],
      failed: [
        { series: "A", error: "no A" },
        { series: "B", error: "no B" },
      ],
      skippedMarkets: 0,
    });
  });

  it("fills coverage.failed and errors on partial failure", async () => {
    const env = await runScan(
      { series: ["GOOD", "BAD"] },
      { world: worldWith(btcEvent(), ["BAD"]), phoenix: failingPhoenix },
    );
    expect(env.dataMode).toBe("live");
    expect(env.coverage).toEqual({
      series: ["GOOD", "BAD"],
      ok: ["GOOD"],
      failed: [{ series: "BAD", error: "no BAD" }],
      skippedMarkets: 0,
    });
    expect(env.errors).toEqual([{ source: "phoenix", asset: "BTC", error: "phoenix down" }]);
    expect(env.ideas.length).toBeGreaterThan(0);
    expect(env.ideas.every((i) => i.fairProbability === null)).toBe(true);
  });

  it("threads protocolFeePerContract into the fee breakdown", async () => {
    const env = await runScan(
      { series: ["A"], protocolFeePerContract: 0.01 },
      { world: worldWith(btcEvent()), phoenix: failingPhoenix },
    );
    const priced = env.ideas.filter((i) => i.price !== null);
    expect(priced.length).toBeGreaterThan(0);
    expect(
      priced.every((i) => i.fees.worldProtocol === 0.01 && !i.fees.unverified.includes("worldProtocol")),
    ).toBe(true);
  });

  it("prices a market with a good reference (control for the bad-price cases)", async () => {
    const env = await runScan(
      { series: ["A"] },
      { world: worldWith(btcEvent()), phoenix: phoenixWith(60_000, 60_000) },
    );
    expect(env.errors).toEqual([]);
    expect(env.ideas.some((i) => i.fairProbability !== null)).toBe(true);
  });
});

describe("runScan reports skipped World markets", () => {
  it("counts unparseable markets in coverage and names series and reason in errors", async () => {
    const good = btcEvent();
    const m = good.markets?.[0];
    if (!m) throw new Error("no market");
    // Two extra markets without a CASH accounts entry: unparseable, so dropped.
    const broken = [1, 2].map((n) => ({ ...m, ticker: `${m.ticker}-BROKEN${n}`, accounts: {} }));
    const event: WorldEvent = { ...good, markets: [m, ...broken] };
    const env = await runScan(
      { series: ["A"] },
      { world: worldWith(event), phoenix: phoenixWith(60_000, 60_000) },
    );
    expect(env.coverage.skippedMarkets).toBe(2);
    expect(env.coverage.ok).toEqual(["A"]);
    expect(env.errors).toEqual([
      {
        source: "world",
        series: "A",
        error: expect.stringMatching(/^2 market\(s\) skipped as unparseable: .*BROKEN1.*CASH/),
      },
    ]);
    expect(new Set(env.ideas.map((i) => i.marketTicker))).toEqual(new Set([m.ticker]));
  });
});

describe("runScan bad prices are isolated", () => {
  it("zero Phoenix mark → pricing error, no fair value, scan resolves", async () => {
    const env = await runScan(
      { series: ["A"] },
      { world: worldWith(btcEvent()), phoenix: phoenixWith(0, 60_000) },
    );
    expect(env.errors).toHaveLength(1);
    expect(env.errors[0]).toMatchObject({ source: "pricing", asset: "BTC" });
    expect(env.ideas.length).toBeGreaterThan(0);
    expect(env.ideas.every((i) => i.fairProbability === null && i.reason === "no-reference")).toBe(true);
  });

  it("zero candle close → pricing error, no fair value, scan resolves", async () => {
    const env = await runScan(
      { series: ["A"] },
      { world: worldWith(btcEvent()), phoenix: phoenixWith(60_000, 0) },
    );
    expect(env.errors[0]).toMatchObject({ source: "pricing", asset: "BTC" });
    expect(env.ideas.every((i) => i.fairProbability === null)).toBe(true);
  });

  it("zero World open price → world error, market kept without fair value", async () => {
    const env = await runScan(
      { series: ["A"] },
      { world: worldWith(btcEvent("0")), phoenix: phoenixWith(60_000, 60_000) },
    );
    expect(env.errors).toHaveLength(1);
    expect(env.errors[0]).toMatchObject({ source: "world", asset: "BTC" });
    expect(env.errors[0]?.error).toContain("open_price");
    expect(env.ideas.length).toBeGreaterThan(0);
    expect(env.ideas.every((i) => i.fairProbability === null)).toBe(true);
  });
});

describe("runScan deadline cancels requests", () => {
  it("World body never arrives → ScanError within the deadline, every request aborted", async () => {
    const { stats, fetchImpl } = stalledTransport();
    const world = createWorldClient({ apiKey: "k", fetchImpl });
    const started = Date.now();
    const err = await runScan({ series: ["WXBTC60M", "WXETH60M"], deadlineMs: 100 }, { world }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ScanError);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(stats.calls).toBe(2);
    expect(stats.aborted).toBe(2);
    expect(stats.pending).toBe(0);
  });

  it("Phoenix body never arrives → phoenix error within the deadline, every request aborted", async () => {
    const { stats, fetchImpl } = stalledTransport();
    const phoenix = createPhoenixReader({ fetchImpl });
    const started = Date.now();
    const env = await runScan({ series: ["A"], deadlineMs: 100 }, { world: worldWith(btcEvent()), phoenix });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(env.errors).toEqual([
      { source: "phoenix", asset: "BTC", error: "scan deadline exceeded (100 ms)" },
    ]);
    expect(stats.calls).toBe(2);
    expect(stats.aborted).toBe(2);
    expect(stats.pending).toBe(0);
  });
});

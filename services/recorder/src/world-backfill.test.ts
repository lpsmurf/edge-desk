import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorldClient, WorldPriceHistory } from "@edge-desk/venue-world";
import { describe, expect, it } from "vitest";
import { type BackfillFile, backfill, checkMarketFile } from "./world-backfill.js";

const OPEN = 1_796_191_200;
const market = (ticker: string, over: Record<string, unknown> = {}) => ({
  ticker,
  status: "finalized",
  result: "no",
  openTime: OPEN,
  closeTime: OPEN + 3600,
  metadata: { open_price: 2, close_price: 1 },
  ...over,
});
const row = (ts: number, bid: number | null = 0.4, ask: number | null = 0.6) => ({
  ts,
  bid,
  ask,
  bidQty: 1,
  askQty: 1,
  slotId: 1,
});
const prices = (rows = [row(OPEN + 300), row(OPEN + 600)]): WorldPriceHistory => ({
  yesMint: "Y",
  noMint: "N",
  yes: rows,
  no: rows,
});
const file = (m = market("WXBTC60M-26DEC020600-60"), p = prices()): BackfillFile => ({
  ticker: "WXBTC60M-26DEC020600-60",
  read_at: "2026-12-08T00:00:00Z",
  source: "test",
  request: { start_ts: OPEN, end_ts: OPEN + 3600, resolution: 300 },
  market: m,
  prices: p,
});

describe("checkMarketFile", () => {
  it("accepts a settled hourly market with ordered rows", () => {
    expect(checkMarketFile(file())).toBeNull();
  });
  it("rejects a result that disagrees with the open and close prices", () => {
    expect(checkMarketFile(file(market("WXBTC60M-26DEC020600-60", { result: "yes" })))).toMatch(/disagrees/);
  });
  it("rejects unsettled markets, wrong windows, bad quotes and rows outside the hour", () => {
    expect(checkMarketFile(file(market("WXBTC60M-26DEC020600-60", { status: "active" })))).toMatch(/status/);
    expect(checkMarketFile(file(market("WXBTC60M-26DEC020600-60", { closeTime: OPEN + 900 })))).toMatch(
      /60-minute/,
    );
    expect(checkMarketFile(file(undefined, prices([row(OPEN + 300, 0.7, 0.6)])))).toMatch(/bid\/ask/);
    expect(checkMarketFile(file(undefined, prices([row(OPEN - 1)])))).toMatch(/window/);
    expect(checkMarketFile(file(undefined, prices([row(OPEN + 600), row(OPEN + 300)])))).toMatch(/order/);
    expect(checkMarketFile(file(undefined, prices([])))).toMatch(/no price rows/);
  });
});

describe("backfill", () => {
  const tickers = ["WXBTC60M-26DEC020600-60", "WXBTC60M-26DEC020700-60", "WXBTC60M-26DEC020800-60"];
  const fake = (bad = ""): WorldClient =>
    ({
      listFinalizedEvents: async () => [
        {
          markets: [
            ...tickers.map((t, i) => ({ ticker: t, closeTime: OPEN + 3600 * (i + 1) })),
            { ticker: "WXBTC15M-26DEC020600-15", closeTime: OPEN + 900 },
            { ticker: "WXBTC60M-26NOV010600-60", closeTime: OPEN - 40 * 86_400 },
          ],
        },
      ],
      getMarket: async (t: string) =>
        market(t, {
          openTime: OPEN + 3600 * tickers.indexOf(t),
          closeTime: OPEN + 3600 * (tickers.indexOf(t) + 1),
          ...(t === bad ? { result: "yes" } : {}),
        }),
      getPriceHistory: async (_t: string, r: { startTs: number }) => prices([row(r.startTs + 300)]),
    }) as unknown as WorldClient;

  it("saves settled hourly markets in the window, keeps existing files and reports rejects", async () => {
    const dir = await mkdtemp(join(tmpdir(), "backfill-"));
    await writeFile(join(dir, `${tickers[0]}.json`), "keep\n");
    const r = await backfill(fake(tickers[2]), {
      dir,
      days: 30,
      nowMs: (OPEN + 4 * 3600) * 1000,
      log: () => {},
    });
    expect(r).toEqual({
      saved: 1,
      skippedExisting: 1,
      rejected: [{ ticker: tickers[2], reason: "result disagrees with prices" }],
    });
    expect((await readdir(dir)).sort()).toEqual([`${tickers[0]}.json`, `${tickers[1]}.json`]);
    expect(await readFile(join(dir, `${tickers[0]}.json`), "utf8")).toBe("keep\n");
    const saved = JSON.parse(await readFile(join(dir, `${tickers[1]}.json`), "utf8")) as BackfillFile;
    expect(saved.request).toEqual({ start_ts: OPEN + 3600, end_ts: OPEN + 7200, resolution: 300 });
  });
});

import { placeMarketOrderData } from "@edge-desk/venue-phoenix";
import { describe, expect, it } from "vitest";
import { expectedOrderFromSummary, type OrderSummaryFields } from "./order-expectation.js";
import { PHOENIX_MARKETS, pinnedPhoenixMarket } from "./phoenix-markets.js";

const BLOCKHASH = "CLPcwsm7PBJrhbNjsuHKZeNw9zC6XCYXSDeTLhCiEjmF";
const SOL = PHOENIX_MARKETS.SOL as (typeof PHOENIX_MARKETS)[string];
const request = { symbol: "SOL", side: "short" as const, baseUnits: 0.01, maxSlippageBps: 50 };
// short 0.01 SOL at mark $70, 50 bps → limit $69.65 = 6965 ticks (pinned SOL: tick 100, 2 lot decimals).
const summary = (over: Partial<OrderSummaryFields> = {}): OrderSummaryFields => ({
  symbol: "SOL",
  side: "short",
  baseUnits: 0.01,
  baseLots: "1",
  markPriceUsd: 70,
  worstPriceUsd: 69.65,
  maxSlippageBps: 50,
  priceInTicks: "6965",
  tickSize: SOL.tickSize,
  baseLotsDecimals: SOL.baseLotsDecimals,
  marketAccount: SOL.marketAccount,
  recentBlockhash: BLOCKHASH,
  flight: false,
  ...over,
});
const code = (f: () => unknown) => {
  try {
    f();
    return "ok";
  } catch (e) {
    return (e as { code?: string }).code;
  }
};

describe("pinned Phoenix markets", () => {
  it("pins SOL, BTC and ETH and nothing else", () => {
    expect(Object.keys(PHOENIX_MARKETS).sort()).toEqual(["BTC", "ETH", "SOL"]);
    expect(pinnedPhoenixMarket("DOGE")).toBeNull();
    expect(pinnedPhoenixMarket("toString")).toBeNull();
  });

  it("the builder's SDK encoding with the pinned params gives the lots/ticks the checker accepts", () => {
    for (const [symbol, m] of Object.entries(PHOENIX_MARKETS)) {
      const baseUnits = 10 ** -m.baseLotsDecimals * 3;
      const mark = 1000;
      const limit = mark * (1 + 50 / 10_000);
      const built = placeMarketOrderData({
        side: "long",
        baseUnits,
        priceLimitUsd: limit,
        tickSize: m.tickSize,
        baseLotsDecimals: m.baseLotsDecimals,
      });
      expect(built.numBaseLots).toBe(3n);
      const worst = (Number(built.priceInTicks) * m.tickSize * 10 ** m.baseLotsDecimals) / 1_000_000;
      const s = {
        symbol,
        side: "long" as const,
        baseUnits: 3 / 10 ** m.baseLotsDecimals,
        baseLots: built.numBaseLots.toString(),
        markPriceUsd: mark,
        worstPriceUsd: worst,
        maxSlippageBps: 50,
        priceInTicks: built.priceInTicks.toString(),
        tickSize: m.tickSize,
        baseLotsDecimals: m.baseLotsDecimals,
        marketAccount: m.marketAccount,
        recentBlockhash: BLOCKHASH,
        flight: false,
      };
      const r = { symbol, side: "long" as const, baseUnits, maxSlippageBps: 50 };
      expect(code(() => expectedOrderFromSummary(s, r))).toBe("ok");
    }
  });
});

describe("expectedOrderFromSummary", () => {
  it("returns the exact order (pinned market) and blockhash for a consistent summary", () => {
    expect(expectedOrderFromSummary(summary(), request)).toEqual({
      order: { side: "short", baseLots: "1", priceInTicks: "6965", marketAccount: SOL.marketAccount },
      recentBlockhash: BLOCKHASH,
    });
    // Rounded down to the lot size is fine.
    expect(code(() => expectedOrderFromSummary(summary(), { ...request, baseUnits: 0.0199 }))).toBe("ok");
  });

  it("refuses a summary that differs from the request", () => {
    for (const [s, r] of [
      [summary({ side: "long" }), request],
      [summary({ symbol: "BTC" }), request],
      [summary({ maxSlippageBps: 60 }), request],
      [summary({ flight: true }), request],
      [summary(), { ...request, baseUnits: 0.009 }],
    ] as const) {
      expect(code(() => expectedOrderFromSummary(s, r))).toBe("order-params");
    }
  });

  it("refuses coordinated tampering of lots, decimals, tick size or market account", () => {
    // 100× size shown as the same 0.01 SOL: lots 1→100 and decimals 2→4.
    const bigger = summary({ baseLots: "100", baseLotsDecimals: 4, priceInTicks: "696500", tickSize: 1 });
    expect(code(() => expectedOrderFromSummary(bigger, request))).toBe("order-params");
    expect(
      code(() => expectedOrderFromSummary(summary({ tickSize: 1, priceInTicks: "696500" }), request)),
    ).toBe("order-params");
    expect(code(() => expectedOrderFromSummary(summary({ baseLotsDecimals: 4 }), request))).toBe(
      "order-params",
    );
    const btcMarket = (PHOENIX_MARKETS.BTC as { marketAccount: string }).marketAccount;
    expect(code(() => expectedOrderFromSummary(summary({ marketAccount: btcMarket }), request))).toBe(
      "order-params",
    );
  });

  it("refuses a symbol with no pinned market", () => {
    const s = summary({ symbol: "DOGE" });
    expect(code(() => expectedOrderFromSummary(s, { ...request, symbol: "DOGE" }))).toBe("unknown-market");
  });

  it("requires a well-formed blockhash", () => {
    const { recentBlockhash: _, ...noHash } = summary();
    expect(code(() => expectedOrderFromSummary(noHash as OrderSummaryFields, request))).toBe("blockhash");
    expect(code(() => expectedOrderFromSummary(summary({ recentBlockhash: "" }), request))).toBe("blockhash");
    expect(code(() => expectedOrderFromSummary(summary({ recentBlockhash: "0OIl" }), request))).toBe(
      "blockhash",
    );
  });

  it("refuses lots or ticks that are not the displayed size and price", () => {
    expect(code(() => expectedOrderFromSummary(summary({ baseLots: "2" }), request))).toBe("order-params");
    expect(code(() => expectedOrderFromSummary(summary({ baseLots: "0" }), request))).toBe("order-params");
    expect(code(() => expectedOrderFromSummary(summary({ baseLots: "1.5" }), request))).toBe("order-params");
    expect(code(() => expectedOrderFromSummary(summary({ priceInTicks: "6900" }), request))).toBe(
      "order-params",
    );
    expect(code(() => expectedOrderFromSummary(summary({ marketAccount: "" }), request))).toBe(
      "order-params",
    );
  });

  it("refuses a price limit outside the slippage bound", () => {
    // Short limit below mark − 50 bps, even if the summary says so consistently.
    const s = summary({ priceInTicks: "6900", worstPriceUsd: 69 });
    expect(code(() => expectedOrderFromSummary(s, request))).toBe("order-params");
    // Long limit above mark + 50 bps.
    const long = summary({ side: "long", priceInTicks: "7100", worstPriceUsd: 71 });
    expect(code(() => expectedOrderFromSummary(long, { ...request, side: "long" }))).toBe("order-params");
    const okLong = summary({ side: "long", priceInTicks: "7035", worstPriceUsd: 70.35 });
    expect(code(() => expectedOrderFromSummary(okLong, { ...request, side: "long" }))).toBe("ok");
  });
});

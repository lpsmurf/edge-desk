import { describe, expect, it } from "vitest";
import { expectedOrderFromSummary, type OrderSummaryFields } from "./order-expectation.js";

const BLOCKHASH = "CLPcwsm7PBJrhbNjsuHKZeNw9zC6XCYXSDeTLhCiEjmF";
const MARKET = "BdHBxJjFrR8Ra6wQfp3P5VyinXm7u2EcJ1CRwtN38BBA";
const request = { symbol: "SOL", side: "short" as const, baseUnits: 0.01, maxSlippageBps: 50 };
// short 0.01 SOL at mark $70, 50 bps → limit $69.65 = 696500 ticks (tick 1, 2 lot decimals).
const summary = (over: Partial<OrderSummaryFields> = {}): OrderSummaryFields => ({
  symbol: "SOL",
  side: "short",
  baseUnits: 0.01,
  baseLots: "1",
  markPriceUsd: 70,
  worstPriceUsd: 69.65,
  maxSlippageBps: 50,
  priceInTicks: "696500",
  tickSize: 1,
  baseLotsDecimals: 2,
  marketAccount: MARKET,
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

describe("expectedOrderFromSummary", () => {
  it("returns the exact order and blockhash for a consistent summary", () => {
    expect(expectedOrderFromSummary(summary(), request)).toEqual({
      order: { side: "short", baseLots: "1", priceInTicks: "696500", marketAccount: MARKET },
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

  it("refuses lots or ticks that are not the displayed size and price", () => {
    expect(code(() => expectedOrderFromSummary(summary({ baseLots: "2" }), request))).toBe("order-params");
    expect(code(() => expectedOrderFromSummary(summary({ baseLots: "0" }), request))).toBe("order-params");
    expect(code(() => expectedOrderFromSummary(summary({ baseLots: "1.5" }), request))).toBe("order-params");
    expect(code(() => expectedOrderFromSummary(summary({ priceInTicks: "690000" }), request))).toBe(
      "order-params",
    );
    expect(code(() => expectedOrderFromSummary(summary({ marketAccount: "" }), request))).toBe(
      "order-params",
    );
  });

  it("refuses a price limit outside the slippage bound", () => {
    // Short limit below mark − 50 bps, even if the summary says so consistently.
    const s = summary({ priceInTicks: "690000", worstPriceUsd: 69 });
    expect(code(() => expectedOrderFromSummary(s, request))).toBe("order-params");
    // Long limit above mark + 50 bps.
    const long = summary({ side: "long", priceInTicks: "710000", worstPriceUsd: 71 });
    expect(code(() => expectedOrderFromSummary(long, { ...request, side: "long" }))).toBe("order-params");
    const okLong = summary({ side: "long", priceInTicks: "703500", worstPriceUsd: 70.35 });
    expect(code(() => expectedOrderFromSummary(okLong, { ...request, side: "long" }))).toBe("ok");
  });
});

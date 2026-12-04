import { describe, expect, it } from "vitest";
import {
  checkPhoenixQuote,
  checkPhoenixSize,
  PHOENIX_FLOOR_PRICE_USD,
  PHOENIX_HARD_MAX_BASE_UNITS,
  PHOENIX_MAX_MARK_ORACLE_DIVERGENCE,
  type PhoenixQuoteFields,
  phoenixMaxBaseUnits,
  phoenixQuoteNotionalUsd,
} from "./phoenix-markets.js";
import { DEFAULT_TICKET_LIMITS } from "./state.js";

const T = Date.parse("2026-12-03T00:00:00Z");
/** A normal 0.5 SOL short at a real price of $140. */
const quote = (over: Partial<PhoenixQuoteFields> = {}): PhoenixQuoteFields => ({
  symbol: "SOL",
  side: "short",
  baseUnits: 0.5,
  markPriceUsd: 140,
  worstPriceUsd: 139.3,
  oraclePriceUsd: 140.1,
  maxSlippageBps: 50,
  builtAt: new Date(T).toISOString(),
  expiresAt: new Date(T + 30_000).toISOString(),
  ...over,
});

describe("Phoenix size caps (audit A-1)", () => {
  it("pins the floors and the hard caps derived from $100", () => {
    expect(PHOENIX_FLOOR_PRICE_USD).toEqual({ BTC: 10_000, ETH: 500, SOL: 20 });
    expect(PHOENIX_HARD_MAX_BASE_UNITS).toEqual({ BTC: 0.01, ETH: 0.2, SOL: 5 });
    expect(PHOENIX_MAX_MARK_ORACLE_DIVERGENCE).toBe(0.02);
  });

  it("a lower notional limit lowers the cap; a higher one never raises it", () => {
    expect(phoenixMaxBaseUnits("SOL", { maxNotionalUsd: 50 })).toBe(2.5);
    expect(phoenixMaxBaseUnits("SOL", { maxNotionalUsd: 1_000_000 })).toBe(5);
    expect(phoenixMaxBaseUnits("BTC", { maxNotionalUsd: 1_000_000 })).toBe(0.01);
    expect(phoenixMaxBaseUnits("DOGE", DEFAULT_TICKET_LIMITS)).toBeNull();
    expect(phoenixMaxBaseUnits("constructor", DEFAULT_TICKET_LIMITS)).toBeNull();
  });

  it("checkPhoenixSize passes at the cap and refuses above it or for unpinned symbols", () => {
    expect(checkPhoenixSize("SOL", 5, DEFAULT_TICKET_LIMITS)).toBeNull();
    expect(checkPhoenixSize("ETH", 0.2, DEFAULT_TICKET_LIMITS)).toBeNull();
    expect(checkPhoenixSize("SOL", 5.01, DEFAULT_TICKET_LIMITS)).toMatchObject({
      code: "over-limit",
      message: expect.stringMatching(/above the 5 SOL cap/),
    });
    expect(checkPhoenixSize("BTC", 0.0101, DEFAULT_TICKET_LIMITS)?.code).toBe("over-limit");
    expect(checkPhoenixSize("DOGE", 1, DEFAULT_TICKET_LIMITS)?.code).toBe("over-limit");
    expect(checkPhoenixSize("SOL", Number.NaN, DEFAULT_TICKET_LIMITS)?.code).toBe("invalid-input");
  });
});

describe("checkPhoenixQuote (audit A-1)", () => {
  it("passes a normal short and a normal long", () => {
    expect(checkPhoenixQuote(quote(), DEFAULT_TICKET_LIMITS)).toBeNull();
    expect(
      checkPhoenixQuote(quote({ side: "long", worstPriceUsd: 140.7 }), DEFAULT_TICKET_LIMITS),
    ).toBeNull();
  });

  it("refuses a large short priced off a mark 1000x too low, even when the oracle agrees", () => {
    // Real SOL $140; a compromised API sends mark = oracle = $0.14, so 600 SOL looks like $84.
    const fake = quote({ baseUnits: 600, markPriceUsd: 0.14, worstPriceUsd: 0.1393, oraclePriceUsd: 0.14 });
    expect(fake.baseUnits * fake.markPriceUsd).toBeLessThan(100);
    expect(checkPhoenixQuote(fake, DEFAULT_TICKET_LIMITS)).toMatchObject({
      code: "over-limit",
      message: expect.stringMatching(/cap/),
    });
  });

  it("refuses when mark and oracle diverge by more than 2 %", () => {
    const r = checkPhoenixQuote(quote({ markPriceUsd: 133, worstPriceUsd: 132.4, oraclePriceUsd: 140 }), {
      ...DEFAULT_TICKET_LIMITS,
    });
    expect(r).toMatchObject({ code: "price-check", message: expect.stringMatching(/differs from oracle/) });
    expect(
      checkPhoenixQuote(quote({ markPriceUsd: 140, oraclePriceUsd: 137.3 }), DEFAULT_TICKET_LIMITS),
    ).toBeNull();
  });

  it("refuses a missing or non-positive oracle price", () => {
    for (const oraclePriceUsd of [undefined, 0, -1, Number.NaN]) {
      expect(checkPhoenixQuote(quote({ oraclePriceUsd }), DEFAULT_TICKET_LIMITS)).toMatchObject({
        code: "price-check",
        message: expect.stringMatching(/oracle price is missing/),
      });
    }
  });

  it("prices a short's notional at max(mark, oracle); a long's is unchanged", () => {
    expect(phoenixQuoteNotionalUsd(quote({ baseUnits: 1 }))).toBeCloseTo(140.1, 9);
    expect(
      phoenixQuoteNotionalUsd(
        quote({ side: "long", baseUnits: 1, worstPriceUsd: 140.7, oraclePriceUsd: 141 }),
      ),
    ).toBeCloseTo(140.7, 9);
    // 0.71 SOL: under $100 at mark ($99.40), over at the oracle ($100.47) → refused.
    expect(
      checkPhoenixQuote(quote({ baseUnits: 0.71, oraclePriceUsd: 141.5 }), DEFAULT_TICKET_LIMITS),
    ).toMatchObject({ code: "over-limit", message: expect.stringMatching(/notional/) });
  });
});

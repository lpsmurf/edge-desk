import { describe, expect, it } from "vitest";
import { checkPhoenixQuote } from "./phoenix-markets.js";
import { checkQuoteLimits, HARD_MAX_NOTIONAL_USD } from "./state.js";

const now = Date.parse("2026-12-07T12:00:00Z");
const quote = { notionalUsd: 301.5, maxSlippageBps: 50, builtAtMs: now, expiresAtMs: now + 30_000 };

describe("$100 hard notional cap", () => {
  it("refuses a notional above $100 even when the configured limit is higher", () => {
    const limits = { maxNotionalUsd: 1000, maxSlippageBps: 50, ttlMs: 30_000 };
    expect(checkQuoteLimits(quote, limits)?.code).toBe("over-limit");
    expect(checkQuoteLimits({ ...quote, notionalUsd: HARD_MAX_NOTIONAL_USD }, limits)).toBeNull();
  });

  it("refuses the 2 SOL / $150 short from the audit with a raised limit", () => {
    const r = checkPhoenixQuote(
      {
        symbol: "SOL",
        side: "short",
        baseUnits: 2,
        markPriceUsd: 150,
        worstPriceUsd: 149.25,
        oraclePriceUsd: 150,
        maxSlippageBps: 50,
        builtAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 30_000).toISOString(),
      },
      { maxNotionalUsd: 1000, maxSlippageBps: 50, ttlMs: 30_000 },
    );
    expect(r?.code).toBe("over-limit");
  });
});

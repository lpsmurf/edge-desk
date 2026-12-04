import { DEFAULT_TICKET_LIMITS, TicketError } from "@edge-desk/ticket";
import type { MarketOrderSummary } from "@edge-desk/venue-phoenix";
import { describe, expect, it } from "vitest";
import { CLIENT_HARD_LIMITS, checkResponseQuote, clampLimits, quoteFromResponse } from "./ticket-client";
import type { TicketRouteOk } from "./ticket-route";

const T = Date.parse("2026-12-03T00:00:00Z");
const response = (
  over: Partial<MarketOrderSummary> = {},
  limits = { ...DEFAULT_TICKET_LIMITS },
): TicketRouteOk =>
  ({
    txBase64: "AQAB",
    summary: {
      symbol: "SOL",
      side: "short",
      baseUnits: 0.5,
      markPriceUsd: 140,
      oraclePriceUsd: 140.1,
      worstPriceUsd: 139.3,
      maxSlippageBps: 50,
      builtAt: new Date(T).toISOString(),
      expiresAt: new Date(T + 30_000).toISOString(),
      ...over,
    },
    limits,
  }) as TicketRouteOk;

describe("browser quote check (Codex P2 on A-1)", () => {
  it("accepts a normal short and prices it at max(mark, oracle)", () => {
    expect(checkResponseQuote(response())).toBeNull();
    expect(quoteFromResponse(response(), T + 100)).toMatchObject({
      notionalUsd: 0.5 * 140.1,
      builtAtMs: T + 100,
      expiresAtMs: T + 30_100,
    });
  });

  it("refuses a tampered 600 SOL short priced at $0.14 (looks like $84)", () => {
    const tampered = response({
      baseUnits: 600,
      markPriceUsd: 0.14,
      oraclePriceUsd: 0.14,
      worstPriceUsd: 0.1393,
    });
    expect(checkResponseQuote(tampered)).toMatchObject({
      code: "over-limit",
      message: expect.stringMatching(/5 SOL cap/),
    });
    expect(() => quoteFromResponse(tampered, T)).toThrow(TicketError);
  });

  it("refuses a missing oracle and a 5 % mark/oracle divergence", () => {
    expect(checkResponseQuote(response({ oraclePriceUsd: undefined as unknown as number }))?.code).toBe(
      "price-check",
    );
    expect(checkResponseQuote(response({ oraclePriceUsd: 147.4 }))?.code).toBe("price-check");
  });

  it("clamps response limits to the client hard caps; a response can only tighten them", () => {
    expect(clampLimits({ maxNotionalUsd: 1e9, maxSlippageBps: 1e6, ttlMs: 1e9 })).toEqual(CLIENT_HARD_LIMITS);
    expect(clampLimits({ maxNotionalUsd: 25, maxSlippageBps: 20, ttlMs: 10_000 })).toEqual({
      maxNotionalUsd: 25,
      maxSlippageBps: 20,
      ttlMs: 10_000,
    });
    expect(clampLimits({ maxNotionalUsd: Number.NaN, maxSlippageBps: -1, ttlMs: 0 })).toEqual(
      CLIENT_HARD_LIMITS,
    );
    // 1 SOL at $140 is over $100 even when the response claims a $1e9 limit.
    const big = response({ baseUnits: 1 }, { maxNotionalUsd: 1e9, maxSlippageBps: 50, ttlMs: 30_000 });
    expect(checkResponseQuote(big)?.code).toBe("over-limit");
  });
});

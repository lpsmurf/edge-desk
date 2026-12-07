import { flight } from "@ellipsis-labs/rise";
import { AccountRole, address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { TICKET_TTL_MS, ticketExpiresAtMs } from "./fresh.js";
import {
  assembleUnsignedTx,
  assertMarkFresh,
  assertTicketFresh,
  buildMarketOrderTx,
  COMPUTE_BUDGET_PROGRAM_ID,
  canPlaceMarketOrder,
  computeUnitLimitIx,
  decodeTx,
  orderFees,
  orderRouting,
  PHOENIX_ORDER_ERROR_MESSAGES,
  PhoenixOrderError,
  worstPriceUsd,
} from "./orders.js";

// Public keys only (no keys are ever needed): a random wallet and the Phoenix program id.
const AUTHORITY = "BfM8RnuY8ZfCCnhUf6UR1F4BLU2fTVg5vgx7PirCGyu9";
const PHOENIX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const BLOCKHASH = "CLPcwsm7PBJrhbNjsuHKZeNw9zC6XCYXSDeTLhCiEjmF";

describe("worstPriceUsd", () => {
  it("moves the mark against the trader", () => {
    expect(worstPriceUsd(100, "long", 50)).toBeCloseTo(100.5, 12);
    expect(worstPriceUsd(100, "short", 50)).toBeCloseTo(99.5, 12);
  });
  it("rejects bad bps and marks", () => {
    expect(() => worstPriceUsd(100, "long", 0)).toThrow(PhoenixOrderError);
    expect(() => worstPriceUsd(100, "short", 5001)).toThrow(/maxSlippageBps/);
    expect(() => worstPriceUsd(0, "long", 10)).toThrow(/mark/);
  });
});

describe("canPlaceMarketOrder", () => {
  const snap = (immediate: boolean, viaColdActivation: boolean) => ({
    capabilities: {
      flags: 0,
      state: "cold" as const,
      capabilities: {
        placeLimitOrder: { immediate: false, viaColdActivation: false },
        placeMarketOrder: { immediate, viaColdActivation },
        riskIncreasingTrade: { immediate: false, viaColdActivation: false },
        riskReducingTrade: { immediate: false, viaColdActivation: false },
        depositCollateral: { immediate: false, viaColdActivation: false },
        withdrawCollateral: { immediate: false, viaColdActivation: false },
      },
    },
  });
  it("allows immediate or cold-activation access, refuses neither", () => {
    expect(canPlaceMarketOrder(snap(true, false))).toBe(true);
    expect(canPlaceMarketOrder(snap(false, true))).toBe(true);
    expect(canPlaceMarketOrder(snap(false, false))).toBe(false);
  });
});

describe("computeUnitLimitIx", () => {
  it("encodes SetComputeUnitLimit (2, u32 LE)", () => {
    const ix = computeUnitLimitIx(800_000);
    expect(ix.programAddress).toBe(COMPUTE_BUDGET_PROGRAM_ID);
    expect(ix.accounts).toEqual([]);
    expect(Array.from(ix.data)).toEqual([2, 0x00, 0x35, 0x0c, 0x00]);
  });
  it("rejects out-of-range limits", () => {
    expect(() => computeUnitLimitIx(0)).toThrow(PhoenixOrderError);
    expect(() => computeUnitLimitIx(1_400_001)).toThrow(PhoenixOrderError);
  });
});

describe("assembleUnsignedTx / decodeTx", () => {
  it("builds an unsigned v0 tx with the authority as fee payer and the given blockhash", () => {
    const phoenixIx = {
      programAddress: address(PHOENIX),
      accounts: [{ address: address(AUTHORITY), role: AccountRole.WRITABLE_SIGNER }],
      data: new Uint8Array([1, 2, 3]),
    };
    const txBase64 = assembleUnsignedTx({
      feePayer: AUTHORITY,
      instructions: [computeUnitLimitIx(800_000), phoenixIx],
      blockhash: BLOCKHASH,
      lastValidBlockHeight: 1n,
    });
    const d = decodeTx(txBase64);
    expect(d.version).toBe(0);
    expect(d.feePayer).toBe(AUTHORITY);
    expect(d.recentBlockhash).toBe(BLOCKHASH);
    expect(d.signatureSlots).toBe(1);
    expect(d.unsigned).toBe(true);
    expect(d.programIds).toEqual([COMPUTE_BUDGET_PROGRAM_ID, PHOENIX]);
  });
});

describe("buildMarketOrderTx input checks (before any network call)", () => {
  const input = {
    authority: AUTHORITY,
    symbol: "SOL",
    side: "short" as const,
    baseUnits: "0.25",
    maxSlippageBps: 50,
  };
  it("rejects an invalid authority", async () => {
    await expect(buildMarketOrderTx({ ...input, authority: "not-a-key" })).rejects.toMatchObject({
      code: "invalid-input",
    });
  });
  it("rejects bad slippage and compute limits", async () => {
    await expect(buildMarketOrderTx({ ...input, maxSlippageBps: 0 })).rejects.toMatchObject({
      code: "invalid-input",
    });
    await expect(buildMarketOrderTx(input, { computeUnitLimit: 0 })).rejects.toMatchObject({
      code: "invalid-input",
    });
  });
});

describe("PhoenixOrderError", () => {
  it("uses stable public messages and keeps upstream detail in a non-enumerable cause", () => {
    const upstream = new Error("HTTP 502 from https://perp-api.phoenix.trade/v1/x body={secret}");
    const e = new PhoenixOrderError("api-error", { cause: upstream });
    expect(e.message).toBe(PHOENIX_ORDER_ERROR_MESSAGES["api-error"]);
    expect(e.cause).toBe(upstream);
    expect(Object.keys(e)).not.toContain("cause");
    expect(JSON.stringify(e)).not.toContain("phoenix.trade");
    expect(JSON.stringify(e)).not.toContain("502");
  });
});

describe("freshness", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  it("accepts marks up to 10 s old and up to 2 s in the future", () => {
    expect(() => assertMarkFresh(now - 10_000, now)).not.toThrow();
    expect(() => assertMarkFresh(now + 2_000, now)).not.toThrow();
  });
  it("refuses older, future or invalid marks with stale-market-data", () => {
    expect(() => assertMarkFresh(now - 10_001, now)).toThrow(
      expect.objectContaining({ code: "stale-market-data" }),
    );
    expect(() => assertMarkFresh(now + 2_001, now)).toThrow(
      expect.objectContaining({ code: "stale-market-data" }),
    );
    expect(() => assertMarkFresh(Number.NaN, now)).toThrow(
      expect.objectContaining({ code: "stale-market-data" }),
    );
  });
  it("ticket expiry is measured from the older of build time and the mark time", () => {
    expect(ticketExpiresAtMs(now, now - 8_000)).toBe(now - 8_000 + TICKET_TTL_MS);
    expect(ticketExpiresAtMs(now, now + 1_000)).toBe(now + TICKET_TTL_MS);
  });

  it("assertTicketFresh refuses at and after expiresAt", () => {
    const summary = { expiresAt: new Date(now + 30_000).toISOString() };
    expect(() => assertTicketFresh(summary, now + 29_999)).not.toThrow();
    expect(() => assertTicketFresh(summary, now + 30_000)).toThrow(
      expect.objectContaining({ code: "ticket-expired" }),
    );
    expect(() => assertTicketFresh({ expiresAt: "garbage" }, now)).toThrow(PhoenixOrderError);
  });
});

describe("orderFees", () => {
  it("estimates at mark and bounds at the larger of mark and worst price", () => {
    const long = orderFees({
      baseUnits: 2,
      markPriceUsd: 100,
      worstPriceUsd: 100.5,
      takerFeeRate: 0.00035,
      builderBps: 2,
    });
    expect(long.takerFeeUsd).toBeCloseTo(200 * 0.00035, 12);
    expect(long.builderFeeUsd).toBeCloseTo(200 * 0.0002, 12);
    expect(long.estFeeUsd).toBeCloseTo(200 * 0.00055, 12);
    expect(long.maxFeeUsd).toBeCloseTo(201 * 0.00055, 12);
    const short = orderFees({
      baseUnits: 2,
      markPriceUsd: 100,
      worstPriceUsd: 99.5,
      takerFeeRate: 0.00035,
      builderBps: 0,
    });
    expect(short.maxFeeUsd).toBeCloseTo(200 * 0.00035, 12);
  });
});

describe("orderRouting", () => {
  const inner = new Uint8Array([9, 9, 9]);
  it("recognises a plain Phoenix instruction", () => {
    expect(orderRouting({ programAddress: address(PHOENIX), data: inner }, PHOENIX)).toEqual({
      flight: false,
    });
  });
  it("decodes the Flight fee override", () => {
    const data = flight.encodeProxyInstructionWithFeeOverrideData(5n, inner);
    expect(orderRouting({ programAddress: flight.FLIGHT_PROGRAM_ADDRESS, data }, PHOENIX)).toEqual({
      flight: true,
      feeBps: 5n,
    });
  });
  it("reports a Flight proxy without override as feeBps null", () => {
    const data = flight.encodeProxyInstructionData(inner);
    expect(orderRouting({ programAddress: flight.FLIGHT_PROGRAM_ADDRESS, data }, PHOENIX)).toEqual({
      flight: true,
      feeBps: null,
    });
  });
  it("refuses any other program", () => {
    expect(() => orderRouting({ programAddress: address(AUTHORITY), data: inner }, PHOENIX)).toThrow(
      expect.objectContaining({ code: "order-build-failed" }),
    );
  });
});

describe("buildMarketOrderTx builder checks (before any network call)", () => {
  it("requires an integer approved fee in [0, 10000] bps", async () => {
    const input = {
      authority: AUTHORITY,
      symbol: "SOL",
      side: "long" as const,
      baseUnits: "0.25",
      maxSlippageBps: 50,
    };
    await expect(
      buildMarketOrderTx({ ...input, builder: { authority: AUTHORITY, feeBps: 1.5 } }),
    ).rejects.toMatchObject({
      code: "invalid-input",
    });
    await expect(
      buildMarketOrderTx({ ...input, builder: { authority: AUTHORITY, feeBps: -1 } }),
    ).rejects.toMatchObject({
      code: "invalid-input",
    });
  });
});

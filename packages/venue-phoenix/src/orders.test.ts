import { AccountRole, address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import {
  assembleUnsignedTx,
  buildMarketOrderTx,
  COMPUTE_BUDGET_PROGRAM_ID,
  canPlaceMarketOrder,
  computeUnitLimitIx,
  decodeTx,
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

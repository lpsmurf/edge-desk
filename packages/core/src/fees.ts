import type { FeeBreakdown } from "./types.js";

/**
 * World platform fee per contract when buying at price p (outcome pays 1 CASH):
 *   fee = k · p · (1 − p),  k = platformFeeScale / 1000.
 * This is the optional fee an integrator (us) charges; it is 0 at p = 0 and p = 1
 * and largest at p = 0.5 (k / 4).
 * Source: World fees docs, see specs/001-world-fair-value/research.md.
 * On-chain rounding to CASH token units is not modelled here.
 */
export function worldPlatformFeePerContract(price: number, platformFeeScale: number): number {
  assertPrice(price);
  if (!Number.isInteger(platformFeeScale) || platformFeeScale < 0 || platformFeeScale > 999) {
    throw new RangeError("platformFeeScale must be an integer in [0, 999]");
  }
  return (platformFeeScale / 1000) * price * (1 - price);
}

export interface FeeBreakdownInput {
  /** Executable price (ask) in [0, 1]. */
  price: number;
  /** Integer 0–999, see {@link worldPlatformFeePerContract}. */
  platformFeeScale: number;
  /**
   * World protocol fee per contract, in CASH. Not yet confirmed from a real `/order` quote:
   * when omitted we use 0 and list "worldProtocol" in `unverified` so it is never hidden.
   */
  protocolFeePerContract?: number | undefined;
  /** Expected slippage per contract, in CASH (from book depth or a flat parameter). */
  slippagePerContract?: number;
}

/** All per-contract costs of buying one outcome at `price`; `total` is their plain sum. */
export function feeBreakdown({
  price,
  platformFeeScale,
  protocolFeePerContract,
  slippagePerContract = 0,
}: FeeBreakdownInput): FeeBreakdown {
  const unverified: string[] = [];
  let worldProtocol = 0;
  if (protocolFeePerContract === undefined) {
    unverified.push("worldProtocol");
  } else {
    assertNonNegative(protocolFeePerContract, "protocolFeePerContract");
    worldProtocol = protocolFeePerContract;
  }
  assertNonNegative(slippagePerContract, "slippagePerContract");
  const worldPlatform = worldPlatformFeePerContract(price, platformFeeScale);
  return {
    worldProtocol,
    worldPlatform,
    slippage: slippagePerContract,
    total: worldProtocol + worldPlatform + slippagePerContract,
    unverified,
  };
}

/**
 * Phoenix perp taker fee as a fraction of notional: 0.035% (3.5 bps).
 * Source: docs.phoenix.trade fees page and the phoenix.trade trading UI, read 2 Dec 2026.
 * Re-check before relying on it; fee tiers or promotions may change it.
 */
export const PHOENIX_TAKER_FEE = 0.00035;

/** Phoenix taker fee in USD for a fill of `notionalUsd`, plus an optional builder fee in bps. */
export function phoenixTakerFeeUsd(notionalUsd: number, builderBps = 0): number {
  assertNonNegative(notionalUsd, "notionalUsd");
  assertNonNegative(builderBps, "builderBps");
  return notionalUsd * (PHOENIX_TAKER_FEE + builderBps / 10_000);
}

function assertPrice(price: number): void {
  if (!Number.isFinite(price) || price < 0 || price > 1) {
    throw new RangeError("price must be a finite number in [0, 1]");
  }
}

function assertNonNegative(x: number, name: string): void {
  if (!Number.isFinite(x) || x < 0) throw new RangeError(`${name} must be finite and >= 0`);
}

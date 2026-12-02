import { PHOENIX_TAKER_FEE } from "./fees.js";
import { type FairYesInput, fairYes } from "./updown.js";

export interface BinaryDeltaResult {
  /** ∂P(YES)/∂S, per USD of reference price. 0 in the zero-variance (step) case. */
  delta: number;
  /** P(YES) from the same call, so callers price and hedge from one model state. */
  pYes: number;
  /** Argument passed to Φ (see {@link fairYes}). */
  d: number;
  /** Standard deviation of log(close / S); 0 in the step case. */
  sd: number;
}

/**
 * Sensitivity of P(YES) to the reference price S, from the same model as {@link fairYes}.
 *
 * With d = (ln(S + b) − ln K)/sd − sd/2 we have ∂d/∂S = 1/((S + b)·sd), so
 *   ∂P/∂S = φ(d) / (S_ref · sd),  S_ref = S + basis.
 * In the zero-variance case P is a step at S_ref = K; we return delta 0 there (no finite hedge).
 */
export function binaryDelta(input: FairYesInput): BinaryDeltaResult {
  const { pYes, d, variance } = fairYes(input);
  if (variance === 0) return { delta: 0, pYes, d, sd: 0 };
  const sd = Math.sqrt(variance);
  const ref = input.S + (input.basis ?? 0);
  const pdf = Math.exp((-d * d) / 2) / Math.sqrt(2 * Math.PI);
  return { delta: pdf / (ref * sd), pYes, d, sd };
}

/** Seconds before close under which a near-the-money hedge is flagged unstable. */
export const HEDGE_UNSTABLE_TAU_SEC = 300;
/** |S − K| / K under which a near-expiry hedge is flagged unstable (0.1%). */
export const HEDGE_UNSTABLE_GAP = 0.001;
/** Hedge notional above this multiple of the binary stake is flagged unstable. */
export const HEDGE_MAX_NOTIONAL_TO_STAKE = 10;

export interface HedgeInput {
  /** Binary outcome held or about to be bought. */
  outcome: "YES" | "NO";
  /** Number of binary contracts (each pays 1 CASH), ≥ 0. */
  contracts: number;
  /** ∂P(YES)/∂S from {@link binaryDelta}. */
  delta: number;
  /** Phoenix price used to value the hedge, USD. */
  S: number;
  /** Phoenix lot size in base units (e.g. 0.01 SOL). Sizes round down to a multiple of it. */
  lotSize: number;
  /** Phoenix minimum order size in base units. */
  minSize: number;
  /** Phoenix taker fee as a fraction of notional; defaults to {@link PHOENIX_TAKER_FEE}. */
  takerFee?: number;
  /** Builder (Flight) fee in basis points, 0 when not routed through Flight. */
  builderBps?: number;
  /** Seconds until the binary market closes. */
  tauSec: number;
  /** |S − K| / K: relative distance of the price from the open price. */
  relGap: number;
  /** Cash paid (or to be paid) for the binary position, USD. */
  stakeUsd: number;
}

export type HedgeUnstableReason = "high-gamma-near-expiry" | "hedge-exceeds-stake-multiple";

export interface HedgeResult {
  /** Perp side that offsets the binary's delta; null when there is nothing to hedge. */
  side: "long" | "short" | null;
  /** Hedge size in base units, rounded down to the lot size. */
  baseUnits: number;
  notionalUsd: number;
  /** Taker plus builder fee for opening the hedge, USD. */
  feeUsd: number;
  unstable: boolean;
  unstableReasons: HedgeUnstableReason[];
  /** Why no order is offered; null when the hedge can be ordered. */
  reason: "below-minimum" | "no-delta" | null;
  /** True only for an orderable, stable hedge; the UI pre-selects it. */
  preselect: boolean;
}

/**
 * Perp hedge that offsets a binary position's price sensitivity right now.
 *
 * YES gains when S rises (delta > 0), so it is hedged with a short of contracts·delta base units;
 * NO is the mirror image and is hedged with a long. The size rounds down to the lot size, never up.
 * The hedge is flagged unstable (and not pre-selected) close to expiry with S near K, where gamma is
 * large and the delta jumps, or when the hedge would be much larger than the binary stake.
 */
export function hedgeForPosition(input: HedgeInput): HedgeResult {
  const { outcome, contracts, delta, S, lotSize, minSize, tauSec, relGap, stakeUsd } = input;
  const takerFee = input.takerFee ?? PHOENIX_TAKER_FEE;
  const builderBps = input.builderBps ?? 0;
  check("contracts", contracts, 0);
  check("delta", delta, 0);
  check("S", S, Number.MIN_VALUE);
  check("lotSize", lotSize, Number.MIN_VALUE);
  check("minSize", minSize, 0);
  check("takerFee", takerFee, 0);
  check("builderBps", builderBps, 0);
  check("relGap", relGap, 0);
  check("stakeUsd", stakeUsd, 0);
  if (!Number.isFinite(tauSec)) throw new RangeError("hedgeForPosition: tauSec must be finite");

  const rawUnits = contracts * delta;
  const unstableReasons: HedgeUnstableReason[] = [];
  if (tauSec < HEDGE_UNSTABLE_TAU_SEC && relGap < HEDGE_UNSTABLE_GAP) {
    unstableReasons.push("high-gamma-near-expiry");
  }
  if (rawUnits * S > HEDGE_MAX_NOTIONAL_TO_STAKE * stakeUsd) {
    unstableReasons.push("hedge-exceeds-stake-multiple");
  }
  const unstable = unstableReasons.length > 0;

  // Small tolerance (1e-9 lot) so float noise such as 0.29 / 0.01 = 28.999… still gives 29 lots.
  const lots = Math.floor(rawUnits / lotSize + 1e-9);
  const baseUnits = lots * lotSize;
  const side = outcome === "YES" ? "short" : "long";

  if (rawUnits === 0) {
    return {
      side: null,
      baseUnits: 0,
      notionalUsd: 0,
      feeUsd: 0,
      unstable,
      unstableReasons,
      reason: "no-delta",
      preselect: false,
    };
  }
  if (lots === 0 || baseUnits < minSize) {
    return {
      side,
      baseUnits: 0,
      notionalUsd: 0,
      feeUsd: 0,
      unstable,
      unstableReasons,
      reason: "below-minimum",
      preselect: false,
    };
  }
  const notionalUsd = baseUnits * S;
  const feeUsd = notionalUsd * (takerFee + builderBps / 10_000);
  return {
    side,
    baseUnits,
    notionalUsd,
    feeUsd,
    unstable,
    unstableReasons,
    reason: null,
    preselect: !unstable,
  };
}

function check(name: string, v: number, min: number): void {
  if (!Number.isFinite(v) || v < min) {
    throw new RangeError(`hedgeForPosition: ${name} must be finite and >= ${min}, got ${v}`);
  }
}

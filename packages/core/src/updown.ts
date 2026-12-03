import { normCdf } from "./normal.js";

export const SECONDS_PER_YEAR = 365 * 24 * 3600;

export interface FairYesInput {
  /** Reference price in USD (Phoenix mark of the same asset). */
  S: number;
  /** Open price in USD as published by World. */
  K: number;
  /** Seconds until market close. ≤ 0 means at or past close. */
  tauSec: number;
  /** Annualized volatility, e.g. 0.45 for 45%. */
  sigmaAnnual: number;
  /** Settlement TWAP window in seconds (World Up/Down: Chainlink 60 s TWAP). */
  twapSec?: number;
  /** Additive USD basis so that S + basis approximates the Chainlink price. */
  basis?: number;
}

export interface FairYesResult {
  /** P(YES) = P(settlement close ≥ open). */
  pYes: number;
  /** Variance of log(close / S) in years-units (σ² · effective years). */
  variance: number;
  /** σ·√(effective years), computed without squaring σ; 0 in the zero-variance case. */
  sd: number;
  /** Argument passed to Φ; ±Infinity in the zero-variance case. */
  d: number;
}

/**
 * Fair probability that an Up/Down market settles YES (close ≥ open).
 *
 * Model: driftless log-normal price (log drift −σ²/2, so the price is a martingale),
 * with the settlement close taken as an arithmetic average over the last `w` seconds.
 *
 * TWAP reasoning: the close is an average of prices over [T − w, T]. Before the window
 * starts the price moves with full variance σ²·max(τ − w, 0). Inside the window, an
 * arithmetic average of a Brownian path over a span of length L has variance L/3 of the
 * point price at the end of that span, so the window contributes σ²·min(τ, w)/3. Once
 * τ < w we use only that averaged part. That is a rough fallback: it ignores the part of
 * the average already observed (which both fixes part of the close and shrinks the
 * remaining variance by about (τ/w)²). plan.md marks markets inside the last `w`
 * seconds as not actionable, so this region only needs to be sane, not exact.
 *
 * Limits:
 * - The average of log-normals is not log-normal; we use a log-normal with the same
 *   log-variance. Fine for the tiny variances of ≤ 60 min windows.
 * - The open price is also a TWAP, but we treat it as known once World publishes it.
 *   Before that the caller must not price the market (reason "no-open-price").
 * - Phoenix mark vs Chainlink basis is a single additive constant, to be measured.
 * - No jumps, no drift, constant σ.
 *
 * pYes = Φ(ln(S/K)/√v − √v/2). If v = 0 (τ ≤ 0 or σ = 0): pYes = 1 if S ≥ K else 0
 * (ties go to YES, matching the "close ≥ open" settlement rule).
 */
export function fairYes({ S, K, tauSec, sigmaAnnual, twapSec = 60, basis = 0 }: FairYesInput): FairYesResult {
  if (!Number.isFinite(S) || S <= 0) throw new RangeError("fairYes: S must be finite and > 0");
  if (!Number.isFinite(K) || K <= 0) throw new RangeError("fairYes: K must be finite and > 0");
  if (!Number.isFinite(tauSec)) throw new RangeError("fairYes: tauSec must be finite");
  if (!Number.isFinite(sigmaAnnual) || sigmaAnnual < 0) {
    throw new RangeError("fairYes: sigmaAnnual must be finite and >= 0");
  }
  if (!Number.isFinite(twapSec) || twapSec < 0)
    throw new RangeError("fairYes: twapSec must be finite and >= 0");
  if (!Number.isFinite(basis)) throw new RangeError("fairYes: basis must be finite");
  const ref = S + basis;
  if (!Number.isFinite(ref) || ref <= 0) throw new RangeError("fairYes: S + basis must be finite and > 0");

  const tau = Math.max(tauSec, 0);
  const effectiveSec = Math.max(tau - twapSec, 0) + Math.min(tau, twapSec) / 3;

  // Exact zero (no time left or zero volatility) is the only case that gives the step.
  if (effectiveSec === 0 || sigmaAnnual === 0) {
    const yes = ref >= K;
    return {
      pYes: yes ? 1 : 0,
      variance: 0,
      sd: 0,
      d: yes ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY,
    };
  }
  // sd computed without squaring sigma, so tiny volatility doesn't underflow into false certainty.
  const sd = sigmaAnnual * Math.sqrt(effectiveSec / SECONDS_PER_YEAR);
  if (!(sd > 0) || !Number.isFinite(sd)) {
    throw new RangeError("fairYes: volatility/time too extreme to price (sd underflow or overflow)");
  }
  const variance = sd * sd;
  // Log of each price separately avoids overflow in ref / K for extreme inputs.
  const d = (Math.log(ref) - Math.log(K)) / sd - sd / 2;
  if (!Number.isFinite(d)) throw new RangeError("fairYes: non-finite d");
  return { pYes: normCdf(d), variance, sd, d };
}

/** P(NO) = 1 − P(YES). Same inputs as {@link fairYes}. */
export function fairNo(input: FairYesInput): number {
  return 1 - fairYes(input).pYes;
}

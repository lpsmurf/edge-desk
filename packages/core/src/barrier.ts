// Barrier (touch) and terminal probabilities for BTC year-high / year-low markets (spec 013 T002). Pure.
import { normCdf } from "./normal.js";
import { SECONDS_PER_YEAR } from "./updown.js";

/** Broadie–Glasserman–Kou continuity correction constant: −ζ(1/2)/√(2π). */
export const BG_BETA = 0.5826;
/** Fair YES below this (half a cent) is shown as ≈0: fees dominate, no edge is claimed. */
export const NEAR_ZERO_FAIR = 0.005;

export const BARRIER_MODEL_CONTINUOUS = "touch, zero drift, continuous monitoring";

export interface BarrierTouchInput {
  /** "low": YES if the price trades below B at any point; "high": above B. */
  direction: "low" | "high";
  /** Reference price now (USD). */
  S: number;
  /** Barrier (USD). */
  B: number;
  /** Seconds left in the monitoring window. ≤ 0 means the window is over. */
  tauSec: number;
  /** Annualised volatility. */
  sigmaAnnual: number;
  /** Lowest (direction low) or highest (direction high) price so far in the window, if known. */
  extremeSoFar?: number;
  /** Seconds between monitoring points; omitted = continuous monitoring. */
  monitoringIntervalSec?: number;
}

export type BarrierResult =
  | {
      ok: true;
      pYes: number;
      /** The barrier was already crossed (extreme so far or spot): YES is decided, pYes = 1. */
      alreadyTouched: boolean;
      /** pYes < NEAR_ZERO_FAIR: show as ≈0, claim no edge. */
      nearZero: boolean;
      /** Barrier the closed form used (moved away from spot under discrete monitoring). */
      effectiveBarrier: number;
      model: string;
    }
  | { ok: false; error: string };

export type TerminalResult = { ok: true; pAbove: number; pBelow: number } | { ok: false; error: string };

const bad = (error: string): { ok: false; error: string } => ({ ok: false, error });

function validate(S: number, B: number, tauSec: number, sigma: number): string | null {
  if (!(Number.isFinite(S) && S > 0)) return "S must be finite and > 0";
  if (!(Number.isFinite(B) && B > 0)) return "B must be finite and > 0";
  if (!Number.isFinite(tauSec)) return "tauSec must be finite";
  if (!(Number.isFinite(sigma) && sigma >= 0)) return "sigmaAnnual must be finite and >= 0";
  return null;
}

/**
 * Probability that a driftless price touches a barrier before the window ends.
 *
 * Model: ln S_t = ln S_0 + ν t + σ W_t with ν = −σ²/2, i.e. zero drift in the price (a martingale),
 * constant σ, no jumps. With x = ln(B/S), s = σ√T, first passage of Brownian motion with drift ν:
 *   low  (x < 0): P(min X ≤ x) = Φ((x − νT)/s) + e^{2νx/σ²} Φ((x + νT)/s)
 *   high (x > 0): P(max X ≥ x) = Φ((−x + νT)/s) + e^{2νx/σ²} Φ((−x − νT)/s)
 * and with ν = −σ²/2 the drift factor e^{2νx/σ²} = e^{−x} = S/B, so
 *   low:  Φ((x + s²/2)/s) + (S/B) Φ((x − s²/2)/s)
 *   high: Φ((−x − s²/2)/s) + (S/B) Φ((−x + s²/2)/s)
 * Discrete monitoring every Δt: barrier moved away from spot to B·e^{∓0.5826 σ√Δt}
 * (Broadie, Glasserman & Kou 1997), − for low, + for high.
 * Already touched (extreme so far or spot at/through the barrier) → exactly 1. τ ≤ 0 or σ = 0 → 0
 * unless touched. Invalid inputs return { ok: false } instead of throwing.
 */
export function barrierTouch(input: BarrierTouchInput): BarrierResult {
  const { direction, S, B, tauSec, sigmaAnnual: sigma, extremeSoFar, monitoringIntervalSec } = input;
  if (direction !== "low" && direction !== "high") return bad("direction must be low or high");
  const invalid = validate(S, B, tauSec, sigma);
  if (invalid) return bad(invalid);
  if (extremeSoFar !== undefined && !(Number.isFinite(extremeSoFar) && extremeSoFar > 0)) {
    return bad("extremeSoFar must be finite and > 0");
  }
  if (
    monitoringIntervalSec !== undefined &&
    !(Number.isFinite(monitoringIntervalSec) && monitoringIntervalSec > 0)
  ) {
    return bad("monitoringIntervalSec must be finite and > 0");
  }
  const model =
    monitoringIntervalSec === undefined
      ? BARRIER_MODEL_CONTINUOUS
      : `touch, zero drift, discrete monitoring every ${monitoringIntervalSec} s (barrier shift 0.5826·σ·√Δt)`;
  const low = direction === "low";
  // "trades below B" / "above B": strictly through for the recorded extreme; spot at B is a touch.
  const touched =
    (extremeSoFar !== undefined && (low ? extremeSoFar < B : extremeSoFar > B)) || (low ? S <= B : S >= B);
  const done = (pYes: number, effectiveBarrier: number): BarrierResult => ({
    ok: true,
    pYes,
    alreadyTouched: touched,
    nearZero: pYes < NEAR_ZERO_FAIR,
    effectiveBarrier,
    model,
  });
  if (touched) return done(1, B);
  if (tauSec <= 0 || sigma === 0) return done(0, B);

  const effB =
    monitoringIntervalSec === undefined
      ? B
      : B * Math.exp((low ? -1 : 1) * BG_BETA * sigma * Math.sqrt(monitoringIntervalSec / SECONDS_PER_YEAR));
  const s = sigma * Math.sqrt(tauSec / SECONDS_PER_YEAR);
  if (!(s > 0 && Number.isFinite(s))) return bad("volatility/time too extreme to price");
  const x = Math.log(effB) - Math.log(S);
  const half = (s * s) / 2;
  const ratio = Math.exp(-x); // S / B_eff: the drift factor e^{2νx/σ²} with ν = −σ²/2
  const p = low
    ? normCdf((x + half) / s) + ratio * normCdf((x - half) / s)
    : normCdf((-x - half) / s) + ratio * normCdf((-x + half) / s);
  if (!Number.isFinite(p)) return bad("non-finite probability");
  return done(Math.min(1, Math.max(0, p)), effB);
}

/**
 * Terminal probability for "price above/below K at T" under the same driftless log-normal:
 * P(S_T > K) = Φ((ln(S/K) − s²/2)/s), s = σ√T; P(S_T < K) = 1 − P(S_T > K).
 * τ ≤ 0 or σ = 0: the step at S (S > K → above; S < K → below; S = K → neither strictly, both 0).
 */
export function terminalProbability(
  S: number,
  K: number,
  tauSec: number,
  sigmaAnnual: number,
): TerminalResult {
  const invalid = validate(S, K, tauSec, sigmaAnnual)?.replace(/^B /, "K ");
  if (invalid) return bad(invalid);
  if (tauSec <= 0 || sigmaAnnual === 0) {
    return { ok: true, pAbove: S > K ? 1 : 0, pBelow: S < K ? 1 : 0 };
  }
  const s = sigmaAnnual * Math.sqrt(tauSec / SECONDS_PER_YEAR);
  if (!(s > 0 && Number.isFinite(s))) return bad("volatility/time too extreme to price");
  const pAbove = normCdf((Math.log(S) - Math.log(K) - (s * s) / 2) / s);
  return { ok: true, pAbove, pBelow: 1 - pAbove };
}

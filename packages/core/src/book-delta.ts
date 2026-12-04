// BTC delta of a World book and the Phoenix perp size that offsets it (spec 014 T002). Pure.

import { type BarrierTouchInput, BG_BETA, barrierTouch } from "./barrier.js";
import { binaryDelta, floorToLot } from "./hedge.js";
import { normCdf } from "./normal.js";
import { type FairYesInput, fairYes, SECONDS_PER_YEAR } from "./updown.js";

/** Positions with this little time to close (or inside their settlement TWAP) are not hedged. */
export const HIGH_GAMMA_SEC = 600;
/** Relative spot bump for the finite-difference delta (±0.1%). */
export const FD_BUMP = 0.001;
/** Stated with every book result (spec 014 FR-004). */
export const JUMP_RISK_WARNING = "A delta hedge does not remove binary jump risk at settlement.";

/**
 * How one position is priced against the Phoenix BTC spot.
 * - updown: {@link fairYes} inputs with S = raw Phoenix spot and basis = −(open-minute Phoenix − World open),
 *   so S + basis is the adjusted spot evaluate prices with and the delta is w.r.t. Phoenix spot.
 * - barrier: {@link barrierTouch} inputs, S = Phoenix spot.
 * - priced: any other model as P(YES) as a function of spot; delta by finite difference.
 * - touched: barrier already (or probably) touched: delta 0, flagged.
 * - no-exposure: not a BTC market or not a supported one: listed, delta 0.
 * - unpriced: a BTC market that could not be priced (e.g. needs YTD extreme): listed, excluded.
 * - stale: inputs older than their freshness limit: listed with delta 0, excluded.
 * - withheld: priced, but an input check withheld it (open price unverified, bridge incomplete, Phoenix extreme
 *   near the barrier): listed with delta 0, excluded.
 */
export type BookLineModel =
  | { kind: "updown"; input: FairYesInput }
  | { kind: "barrier"; input: BarrierTouchInput }
  | { kind: "priced"; S: number; pYes: (S: number) => number }
  | { kind: "touched"; reason: string }
  | { kind: "no-exposure"; reason: string }
  | { kind: "unpriced"; reason: string }
  | { kind: "stale"; reason: string }
  | { kind: "withheld"; reason: string };

export interface BookLineInput {
  /** Market ticker (or another id shown to the user). */
  id: string;
  side: "yes" | "no";
  /** Contracts held; each pays $1. */
  contracts: number;
  /** Seconds until the market closes; null when unknown (never hedged then). */
  timeToCloseSec: number | null;
  /** Settlement TWAP window (Up/Down), seconds. */
  twapSec?: number;
  model: BookLineModel;
}

export type BookLineStatus =
  | "hedged"
  | "high-gamma"
  | "touched"
  | "no-exposure"
  | "unpriced"
  | "stale"
  | "inputs-withheld";
export type DeltaMethod = "analytic-updown" | "analytic-barrier" | "finite-difference";

export interface BookLine {
  id: string;
  side: "yes" | "no";
  contracts: number;
  status: BookLineStatus;
  method: DeltaMethod | null;
  /** Model P(YES); null when not priced. */
  pYes: number | null;
  /** ∂P(side)/∂S per contract: USD per $1 BTC move per contract. NO = −YES. */
  deltaPerContract: number;
  /** contracts × deltaPerContract: USD per $1 BTC move, i.e. the BTC-equivalent position. */
  deltaBtc: number;
  /** deltaBtc × spot: the USD value of the equivalent BTC position. */
  deltaUsd: number;
  /** True when deltaBtc counts toward the suggested hedge. */
  includedInHedge: boolean;
  flags: string[];
  reason?: string;
}

/** Central finite difference ∂P/∂S with a relative bump h (P(S(1+h)) − P(S(1−h))) / (2hS). */
export function finiteDifferenceDelta(price: (S: number) => number, S: number, h = FD_BUMP): number {
  if (!(Number.isFinite(S) && S > 0)) throw new RangeError("finiteDifferenceDelta: S must be finite and > 0");
  if (!(Number.isFinite(h) && h > 0 && h < 1))
    throw new RangeError("finiteDifferenceDelta: h must be in (0, 1)");
  const up = price(S * (1 + h));
  const dn = price(S * (1 - h));
  const d = (up - dn) / (2 * h * S);
  if (!Number.isFinite(d)) throw new RangeError("finiteDifferenceDelta: non-finite delta");
  return d;
}

/**
 * Finite difference with an adaptive bump: start at h = {@link FD_BUMP} and halve until two successive
 * estimates agree within `relTol` (relative, or 1e-12 absolute). Throws when it does not converge.
 */
export function adaptiveFiniteDifferenceDelta(
  price: (S: number) => number,
  S: number,
  relTol = 1e-3,
  maxHalvings = 20,
): number {
  let h = FD_BUMP;
  let prev = finiteDifferenceDelta(price, S, h);
  for (let i = 0; i < maxHalvings; i++) {
    h /= 2;
    const next = finiteDifferenceDelta(price, S, h);
    if (Math.abs(next - prev) <= Math.max(relTol * Math.abs(next), 1e-12)) return next;
    prev = next;
  }
  throw new RangeError("finite-difference delta did not converge");
}

export type BarrierDeltaResult =
  | { ok: true; delta: number; pYes: number; method: DeltaMethod; alreadyTouched: boolean }
  | { ok: false; error: string };

/**
 * ∂P(touch)/∂S for {@link barrierTouch}. With x = ln(B/S), s = σ√τ, φ = normal density:
 *   low:  P = Φ(a) + (S/B)Φ(b),  a = (x + s²/2)/s, b = (x − s²/2)/s, ∂a/∂S = ∂b/∂S = −1/(S s)
 *         ∂P/∂S = −φ(a)/(S s) + Φ(b)/B − (S/B)φ(b)/(S s); since φ(b)/φ(a) = e^{(a²−b²)/2} = e^x = B/S,
 *         (S/B)φ(b) = φ(a), so ∂P/∂S = Φ(b)/B − 2φ(a)/(S s)  (negative: YES on a low gains as S falls)
 *   high: P = Φ(a′) + (S/B)Φ(b′), a′ = (−x − s²/2)/s, b′ = (−x + s²/2)/s, ∂a′/∂S = ∂b′/∂S = 1/(S s)
 *         and again (S/B)φ(b′) = φ(a′), so ∂P/∂S = Φ(b′)/B + 2φ(a′)/(S s)  (positive)
 * B is the barrier the closed form used (shifted under discrete monitoring; the shift does not depend on S).
 * Already touched, window over or zero volatility → delta 0 (a step has no finite hedge).
 * One periodic observation left: barrierTouch is the terminal digital P(S_T > B) = Φ(d₂), d₂ = (ln(S/B) − s²/2)/s,
 * so ∂P/∂S = φ(d₂)/(S s) for high and −φ(d₂)/(S s) for low.
 */
export function barrierTouchDelta(input: BarrierTouchInput): BarrierDeltaResult {
  const r = barrierTouch(input);
  if (!r.ok) return r;
  const { S, tauSec, sigmaAnnual: sigma, direction } = input;
  if (r.alreadyTouched || tauSec <= 0) {
    return { ok: true, delta: 0, pYes: r.pYes, method: "analytic-barrier", alreadyTouched: r.alreadyTouched };
  }
  const pdf = (z: number) => Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI);
  if (sigma === 0)
    return { ok: true, delta: 0, pYes: r.pYes, method: "analytic-barrier", alreadyTouched: false };
  if (input.observationsRemaining === 1) {
    const s1 = sigma * Math.sqrt(tauSec / SECONDS_PER_YEAR);
    const d2 = (Math.log(S) - Math.log(input.B) - (s1 * s1) / 2) / s1;
    const dAbove = pdf(d2) / (S * s1);
    const delta = direction === "low" ? -dAbove : dAbove;
    if (!Number.isFinite(delta)) return { ok: false, error: "non-finite barrier delta" };
    return { ok: true, delta, pYes: r.pYes, method: "analytic-barrier", alreadyTouched: false };
  }
  const effB =
    input.monitoringIntervalSec === undefined
      ? input.B
      : input.B *
        Math.exp(
          (direction === "low" ? -1 : 1) *
            BG_BETA *
            sigma *
            Math.sqrt(input.monitoringIntervalSec / SECONDS_PER_YEAR),
        );
  const s = sigma * Math.sqrt(tauSec / SECONDS_PER_YEAR);
  const x = Math.log(effB) - Math.log(S);
  const half = (s * s) / 2;
  const delta =
    direction === "low"
      ? normCdf((x - half) / s) / effB - (2 * pdf((x + half) / s)) / (S * s)
      : normCdf((-x + half) / s) / effB + (2 * pdf((-x - half) / s)) / (S * s);
  if (!Number.isFinite(delta)) return { ok: false, error: "non-finite barrier delta" };
  return { ok: true, delta, pYes: r.pYes, method: "analytic-barrier", alreadyTouched: false };
}

function highGamma(l: BookLineInput): string | null {
  const t = l.timeToCloseSec;
  if (t === null || !Number.isFinite(t)) return "time to close unknown";
  if (t <= HIGH_GAMMA_SEC) return `high gamma: ${Math.round(t)} s to close (≤ ${HIGH_GAMMA_SEC} s)`;
  if (l.twapSec !== undefined && t <= l.twapSec)
    return `high gamma: inside the ${l.twapSec} s settlement window`;
  return null;
}

/** Delta of one position. Throws only on invalid contracts; model errors become "unpriced". */
export function bookLineDelta(l: BookLineInput, spotUsd: number): BookLine {
  if (!(Number.isFinite(l.contracts) && l.contracts > 0)) {
    throw new RangeError(`bookLineDelta: contracts must be finite and > 0 (${l.id})`);
  }
  const sign = l.side === "yes" ? 1 : -1;
  const base = { id: l.id, side: l.side, contracts: l.contracts };
  const flat = (status: BookLineStatus, reason: string, pYes: number | null = null): BookLine => ({
    ...base,
    status,
    method: null,
    pYes,
    deltaPerContract: 0,
    deltaBtc: 0,
    deltaUsd: 0,
    includedInHedge: false,
    flags: status === "touched" || status === "stale" || status === "inputs-withheld" ? [status] : [],
    reason,
  });
  const m = l.model;
  if (m.kind === "no-exposure") return flat("no-exposure", `no BTC exposure: ${m.reason}`);
  if (m.kind === "unpriced") return flat("unpriced", m.reason);
  if (m.kind === "touched") return flat("touched", m.reason);
  if (m.kind === "stale") return flat("stale", m.reason);
  if (m.kind === "withheld") return flat("inputs-withheld", m.reason);

  let yesDelta: number;
  let pYes: number;
  let method: DeltaMethod;
  try {
    if (m.kind === "updown") {
      const r = binaryDelta(m.input);
      yesDelta = r.delta;
      pYes = r.pYes;
      method = "analytic-updown";
    } else if (m.kind === "barrier") {
      const r = barrierTouchDelta(m.input);
      if (!r.ok) return flat("unpriced", `cannot price barrier: ${r.error}`);
      if (r.alreadyTouched) return flat("touched", "barrier already touched: delta 0", r.pYes);
      yesDelta = r.delta;
      pYes = r.pYes;
      method = r.method;
    } else {
      yesDelta = adaptiveFiniteDifferenceDelta(m.pYes, m.S);
      pYes = m.pYes(m.S);
      method = "finite-difference";
    }
  } catch (e) {
    return flat("unpriced", `cannot price: ${e instanceof Error ? e.message : String(e)}`);
  }
  const deltaPerContract = sign * yesDelta;
  const deltaBtc = l.contracts * deltaPerContract;
  const hg = highGamma(l);
  return {
    ...base,
    status: hg === null ? "hedged" : "high-gamma",
    method,
    pYes,
    deltaPerContract,
    deltaBtc,
    deltaUsd: deltaBtc * spotUsd,
    includedInHedge: hg === null,
    flags: hg === null ? [] : ["high-gamma"],
    ...(hg === null ? {} : { reason: `${hg}; excluded from the hedge` }),
  };
}

export interface BookHedgeParams {
  /** Phoenix BTC spot (USD) the deltas are taken against. */
  spotUsd: number;
  /** Phoenix lot size in BTC (BTC: 10^-4). */
  lotSize: number;
  /** Phoenix minimum order size in BTC (one lot unless stated). */
  minSize?: number;
  /** Largest hedge notional the ticket accepts (USD); larger hedges are capped, with the reason. */
  maxNotionalUsd?: number;
}

export interface BookHedge {
  /** Perp side that offsets the hedgeable delta; null when no hedge is needed. */
  side: "long" | "short" | null;
  /** Hedge size in BTC, floored toward zero to the lot (after any cap). */
  baseUnits: number;
  notionalUsd: number;
  /** −hedgeable delta in BTC, before lot rounding and cap. */
  targetBtc: number;
  /** Size before the ticket cap. */
  uncappedBaseUnits: number;
  capped: boolean;
  reason: string | null;
}

export interface BookExposure {
  lines: BookLine[];
  /** Sum of every priced line's deltaBtc (including high-gamma lines). */
  netDeltaBtc: number;
  netDeltaUsd: number;
  /** Sum over lines included in the hedge. */
  hedgeableDeltaBtc: number;
  hedgeableDeltaUsd: number;
  /** null when no line is eligible for the hedge (nothing valid to offset). */
  hedge: BookHedge | null;
  warning: typeof JUMP_RISK_WARNING;
}

/**
 * Perp size that offsets a net delta: −netDeltaBtc, floored toward zero to the lot. Below the minimum lot
 * → "no hedge needed". A ticket notional cap floors the size further (reason given); a cap below one lot
 * refuses.
 */
export function bookHedge(netDeltaBtc: number, p: BookHedgeParams): BookHedge {
  if (!Number.isFinite(netDeltaBtc)) throw new RangeError("bookHedge: net delta must be finite");
  if (!(Number.isFinite(p.spotUsd) && p.spotUsd > 0)) throw new RangeError("bookHedge: spot must be > 0");
  if (!(Number.isFinite(p.lotSize) && p.lotSize > 0)) throw new RangeError("bookHedge: lot size must be > 0");
  const minSize = p.minSize ?? p.lotSize;
  if (!(Number.isFinite(minSize) && minSize >= 0)) throw new RangeError("bookHedge: minSize must be >= 0");
  const targetBtc = netDeltaBtc === 0 ? 0 : -netDeltaBtc;
  const side = targetBtc > 0 ? "long" : "short";
  const uncapped = floorToLot(Math.abs(targetBtc), p.lotSize);
  const none = (reason: string): BookHedge => ({
    side: null,
    baseUnits: 0,
    notionalUsd: 0,
    targetBtc,
    uncappedBaseUnits: uncapped,
    capped: false,
    reason,
  });
  if (uncapped === 0 || uncapped < minSize) {
    return none(
      `no hedge needed: |net delta| ${Math.abs(targetBtc).toPrecision(4)} BTC is below the minimum lot ${minSize} BTC`,
    );
  }
  let baseUnits = uncapped;
  let capped = false;
  let reason: string | null = null;
  if (p.maxNotionalUsd !== undefined) {
    if (!(Number.isFinite(p.maxNotionalUsd) && p.maxNotionalUsd > 0))
      throw new RangeError("bookHedge: maxNotionalUsd must be > 0");
    if (uncapped * p.spotUsd > p.maxNotionalUsd) {
      baseUnits = floorToLot(p.maxNotionalUsd / p.spotUsd, p.lotSize);
      capped = true;
      if (baseUnits === 0 || baseUnits < minSize) {
        return {
          ...none(
            `refused: the ticket limit $${p.maxNotionalUsd.toFixed(2)} is below one lot (${minSize} BTC ≈ $${(minSize * p.spotUsd).toFixed(2)})`,
          ),
          capped: true,
        };
      }
      reason = `capped at the ticket limit $${p.maxNotionalUsd.toFixed(2)}: partial hedge ${baseUnits} of ${uncapped} BTC`;
    }
  }
  return {
    side,
    baseUnits,
    notionalUsd: baseUnits * p.spotUsd,
    targetBtc,
    uncappedBaseUnits: uncapped,
    capped,
    reason,
  };
}

/** Per-line deltas, net delta (all priced lines and hedgeable lines) and the suggested Phoenix hedge. */
export function bookExposure(lines: readonly BookLineInput[], p: BookHedgeParams): BookExposure {
  const out = lines.map((l) => bookLineDelta(l, p.spotUsd));
  const netDeltaBtc = out.reduce((a, l) => a + l.deltaBtc, 0);
  const hedgeableDeltaBtc = out.reduce((a, l) => a + (l.includedInHedge ? l.deltaBtc : 0), 0);
  return {
    lines: out,
    netDeltaBtc,
    netDeltaUsd: netDeltaBtc * p.spotUsd,
    hedgeableDeltaBtc,
    hedgeableDeltaUsd: hedgeableDeltaBtc * p.spotUsd,
    hedge: out.some((l) => l.includedInHedge) ? bookHedge(hedgeableDeltaBtc, p) : null,
    warning: JUMP_RISK_WARNING,
  };
}

/** P(YES) of an Up/Down market as a function of spot (for finite-difference checks). */
export const upDownPYes =
  (input: FairYesInput) =>
  (S: number): number =>
    fairYes({ ...input, S }).pYes;

// Two-sided quote advisor for a binary Up/Down market (spec 017 T001). Pure: no I/O, no clock.
// Advisory only: nothing here places, signs or submits an order (spec 017 FR-002).
import { normCdf } from "./normal.js";
import { SECONDS_PER_YEAR } from "./updown.js";

export interface QuoteParams {
  /** Contracts per side when nothing limits it. */
  size: number;
  /** Max |inventory| in YES contracts; a side that would go past it is not quoted (or quoted smaller). */
  inventoryLimit: number;
  /** Multiplier on the 1-sigma move of fair over the next quote interval. */
  k: number;
  /** Half-spread floor, in price points. */
  floorHalfSpread: number;
  /** How long a quote rests before it is refreshed, seconds (the recorded rows are 300 s apart). */
  quoteIntervalSec: number;
  /** At the inventory limit both quotes move by skewFactor × half-spread against the position. */
  skewFactor: number;
}

/** size 10 per side, limit 50, k 0.4: near 50/50 about 12-15¢ wide in the first half hour (World: ~29¢). */
export const DEFAULT_QUOTE_PARAMS: QuoteParams = {
  size: 10,
  inventoryLimit: 50,
  k: 0.4,
  floorHalfSpread: 0.01,
  quoteIntervalSec: 300,
  skewFactor: 1,
};

export const QUOTE_MIN = 0.01;
export const QUOTE_MAX = 0.99;
export const QUOTE_TICK = 0.0001;

export interface SuggestQuotesInput {
  /** Fair P(YES) in [0, 1]. */
  fair: number;
  /** Annualized volatility used for fair, > 0. */
  sigmaAnnual: number;
  /** Seconds to close. */
  tauSec: number;
  /** Settlement TWAP window, seconds. No quotes at or inside it. */
  twapWindowSec: number;
  /** Signed YES contracts held (negative = short YES, i.e. long NO). */
  inventory: number;
  params?: Partial<QuoteParams>;
}

export interface SuggestedQuotes {
  quoting: boolean;
  /** null = this side is not quoted. */
  yesBid: number | null;
  yesAsk: number | null;
  /** 1 − yesAsk (buying NO = selling YES). */
  noBid: number | null;
  /** 1 − yesBid. */
  noAsk: number | null;
  /** Requested contracts per side. */
  size: number;
  /** Contracts offered at yesBid (reduced near the long limit). */
  bidSize: number;
  /** Contracts offered at yesAsk (reduced near the short limit). */
  askSize: number;
  /** floor + k × (1-sigma move of fair over the quote interval), before rounding. */
  halfSpread: number;
  /** 1-sigma move of fair over the quote interval, price points. */
  fairMoveSd: number;
  /** Shift of both quotes, price points; negative when long YES. */
  skew: number;
  /** Cash to hold current inventory (marked at fair) plus one full fill on each side. */
  capitalUsd: number;
  /** Max loss at settlement vs marking inventory at fair, over: no fill, bid fills, ask fills, both. */
  worstCaseLossUsd: number;
  params: QuoteParams;
  reasons: string[];
}

const SQRT_2PI = Math.sqrt(2 * Math.PI);
const normPdf = (x: number): number => (Number.isFinite(x) ? Math.exp((-x * x) / 2) / SQRT_2PI : 0);

/** Φ⁻¹(p) by bisection on normCdf (deterministic, |error| < 1e-12); ±Infinity at 0 and 1. */
export function normInv(p: number): number {
  if (!(p >= 0 && p <= 1)) throw new RangeError("normInv: p must be in [0, 1]");
  if (p === 0) return Number.NEGATIVE_INFINITY;
  if (p === 1) return Number.POSITIVE_INFINITY;
  let lo = -40;
  let hi = 40;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (normCdf(mid) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

const round4 = (x: number): number => Math.round(x * 1e4) / 1e4;
const floorTick = (x: number): number => Math.floor(x / QUOTE_TICK + 1e-9) * QUOTE_TICK;
const ceilTick = (x: number): number => Math.ceil(x / QUOTE_TICK - 1e-9) * QUOTE_TICK;
const clamp = (x: number): number => Math.min(QUOTE_MAX, Math.max(QUOTE_MIN, x));

function checkParams(p: QuoteParams): void {
  const pos = (n: number) => Number.isFinite(n) && n > 0;
  if (!pos(p.size)) throw new RangeError("suggestQuotes: size must be > 0");
  if (!pos(p.inventoryLimit)) throw new RangeError("suggestQuotes: inventoryLimit must be > 0");
  if (!(Number.isFinite(p.k) && p.k >= 0)) throw new RangeError("suggestQuotes: k must be >= 0");
  if (!(Number.isFinite(p.floorHalfSpread) && p.floorHalfSpread >= 0)) {
    throw new RangeError("suggestQuotes: floorHalfSpread must be >= 0");
  }
  if (!pos(p.quoteIntervalSec)) throw new RangeError("suggestQuotes: quoteIntervalSec must be > 0");
  if (!(Number.isFinite(p.skewFactor) && p.skewFactor >= 0)) {
    throw new RangeError("suggestQuotes: skewFactor must be >= 0");
  }
}

/**
 * Worst settlement loss (≥ 0) of: inventory marked at fair, plus any subset of {bid fills bidSize at yesBid,
 * ask fills askSize at yesAsk}, over both outcomes.
 */
function worstCase(
  fair: number,
  inventory: number,
  bid: number | null,
  bidSize: number,
  ask: number | null,
  askSize: number,
): number {
  let worst = 0;
  for (const b of bid === null ? [0] : [0, bidSize]) {
    for (const a of ask === null ? [0] : [0, askSize]) {
      const cash = -inventory * fair - b * (bid ?? 0) + a * (ask ?? 0);
      const pos = inventory + b - a;
      worst = Math.max(worst, -(cash + pos), -cash);
    }
  }
  return worst;
}

/**
 * Bid/ask around fair for a binary that pays $1.
 *
 * Half-spread h = floorHalfSpread + k · σ_fair, where σ_fair is the 1-sigma move of fair over the next
 * quote interval Δt: σ_fair = |dFair/dS| · S · σ · √(Δt/yr). For fair = Φ(d) with d from a log-normal
 * with sd = σ·√(T_eff/yr), |dFair/dS|·S = φ(d)/sd, so σ_fair = φ(d) · √(min(Δt, T_eff) / T_eff), with
 * d = Φ⁻¹(fair) and T_eff = max(τ − w, 0) + min(τ, w)/3 (same TWAP variance as fairYes). σ cancels when
 * it is the σ behind fair; it is kept in the formula so a different quoting σ scales the spread.
 * Δt is capped at T_eff (fair cannot move more than to settlement). σ_fair grows as τ → w (wider quotes
 * near settlement) and shrinks toward 0 or 1 (φ(d) → 0), like World's LP. No quotes once τ ≤ w.
 *
 * Skew: reservation r = fair − skewFactor · h · inventory/limit; bid = r − h, ask = r + h. Long YES lowers
 * both quotes (sell more readily, buy less). Prices: bid rounded down, ask up, to 0.0001, clamped to
 * [0.01, 0.99], never crossed. Sizes are cut so a full fill never takes |inventory| past the limit; a side
 * with size 0 is not quoted.
 */
export function suggestQuotes(input: SuggestQuotesInput): SuggestedQuotes {
  const params: QuoteParams = { ...DEFAULT_QUOTE_PARAMS, ...input.params };
  checkParams(params);
  const { fair, sigmaAnnual, tauSec, twapWindowSec, inventory } = input;
  if (!(Number.isFinite(fair) && fair >= 0 && fair <= 1))
    throw new RangeError("suggestQuotes: fair in [0, 1]");
  if (!(Number.isFinite(sigmaAnnual) && sigmaAnnual > 0)) throw new RangeError("suggestQuotes: sigma > 0");
  if (!Number.isFinite(tauSec)) throw new RangeError("suggestQuotes: tauSec must be finite");
  if (!(Number.isFinite(twapWindowSec) && twapWindowSec >= 0)) {
    throw new RangeError("suggestQuotes: twapWindowSec must be >= 0");
  }
  if (!Number.isFinite(inventory)) throw new RangeError("suggestQuotes: inventory must be finite");

  const reasons: string[] = [];
  const none = (why: string): SuggestedQuotes => ({
    quoting: false,
    yesBid: null,
    yesAsk: null,
    noBid: null,
    noAsk: null,
    size: params.size,
    bidSize: 0,
    askSize: 0,
    halfSpread: 0,
    fairMoveSd: 0,
    skew: 0,
    capitalUsd: Math.abs(inventory) * (inventory >= 0 ? fair : 1 - fair),
    worstCaseLossUsd: worstCase(fair, inventory, null, 0, null, 0),
    params,
    reasons: [...reasons, why],
  });
  if (!(tauSec > twapWindowSec)) {
    return none(`inside settlement window: ${tauSec} s left, TWAP ${twapWindowSec} s; not quoting`);
  }

  const effSec = Math.max(tauSec - twapWindowSec, 0) + Math.min(tauSec, twapWindowSec) / 3;
  const dtSec = Math.min(params.quoteIntervalSec, effSec);
  const sdToClose = sigmaAnnual * Math.sqrt(effSec / SECONDS_PER_YEAR);
  const sensitivity = normPdf(normInv(fair)) / sdToClose; // |dFair/dS| · S
  const fairMoveSd = sensitivity * sigmaAnnual * Math.sqrt(dtSec / SECONDS_PER_YEAR);
  const halfSpread = params.floorHalfSpread + params.k * fairMoveSd;
  const skew = inventory === 0 ? 0 : -params.skewFactor * halfSpread * (inventory / params.inventoryLimit);
  const r = fair + skew;

  // Whole contracts only (World trades whole contracts).
  const bidSize = Math.floor(Math.max(0, Math.min(params.size, params.inventoryLimit - inventory)) + 1e-9);
  const askSize = Math.floor(Math.max(0, Math.min(params.size, params.inventoryLimit + inventory)) + 1e-9);
  const rawBid = r - halfSpread;
  const rawAsk = r + halfSpread;
  let yesBid: number | null = bidSize > 0 ? round4(floorTick(clamp(rawBid))) : null;
  let yesAsk: number | null = askSize > 0 ? round4(ceilTick(clamp(rawAsk))) : null;
  if (bidSize === 0)
    reasons.push(`inventory ${inventory} at the long limit ${params.inventoryLimit}: no YES bid`);
  if (askSize === 0) {
    reasons.push(`inventory ${inventory} at the short limit -${params.inventoryLimit}: no YES ask`);
  }
  // The clamp must never move a quote to the wrong side of fair (bid above, ask below): drop that side.
  // Inventory skew alone may still put a quote past fair when skewFactor > 1; that is deliberate.
  if (yesBid !== null && rawBid < QUOTE_MIN && yesBid > fair) {
    yesBid = null;
    reasons.push(`fair ${fair.toFixed(4)} below the ${QUOTE_MIN} price floor: no YES bid`);
  }
  if (yesAsk !== null && rawAsk > QUOTE_MAX && yesAsk < fair) {
    yesAsk = null;
    reasons.push(`fair ${fair.toFixed(4)} above the ${QUOTE_MAX} price cap: no YES ask`);
  }
  if (yesBid !== null && yesAsk !== null && yesAsk - yesBid < QUOTE_TICK / 2) {
    // Both clamped to the same edge: step the inner one away by a tick.
    if (yesBid >= 0.5) yesBid = round4(yesAsk - QUOTE_TICK);
    else yesAsk = round4(yesBid + QUOTE_TICK);
    reasons.push("quotes hit the price clamp; separated by one tick");
  }
  if (inventory !== 0) reasons.push(`skewed ${skew.toFixed(4)} for inventory ${inventory}`);

  const capitalUsd =
    Math.abs(inventory) * (inventory >= 0 ? fair : 1 - fair) +
    (yesBid === null ? 0 : bidSize * yesBid) +
    (yesAsk === null ? 0 : askSize * (1 - yesAsk));
  return {
    quoting: yesBid !== null || yesAsk !== null,
    yesBid,
    yesAsk,
    noBid: yesAsk === null ? null : round4(1 - yesAsk),
    noAsk: yesBid === null ? null : round4(1 - yesBid),
    size: params.size,
    bidSize: yesBid === null ? 0 : bidSize,
    askSize: yesAsk === null ? 0 : askSize,
    halfSpread,
    fairMoveSd,
    skew,
    capitalUsd,
    worstCaseLossUsd: worstCase(fair, inventory, yesBid, bidSize, yesAsk, askSize),
    params,
    reasons,
  };
}

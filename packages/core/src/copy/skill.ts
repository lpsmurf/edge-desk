import { PHOENIX_TAKER_FEE } from "../fees.js";
import type { RoundTrip } from "./roundtrips.js";

/**
 * Skill-vs-luck score for a copy-trading candidate (spec 008, FR-003/FR-004).
 *
 * The trader's real total net PnL is compared with `sims` random-entry controls. In each control,
 * every eligible round trip is shifted, as a whole, to a uniformly random start in the scoring
 * period and replayed on the same symbol, in the same direction, segment by segment: each
 * FIFO-matched lot piece keeps its own open/close offsets and notional (so scale-ins and partial
 * closes are replayed with their real timing and size). Segments are priced from `priceAt` and
 * charged the taker fee on entry and exit.
 *
 * Why the direction is held fixed: the control should differ from the trader in one thing only,
 * *when* they entered. If directions were randomized, a trader who is simply long in a bull market
 * would beat a control that is half short, and be credited for the market's drift rather than for
 * timing. Keeping each trip's direction means the control earns the same drift, so only entry
 * timing (and exit timing via the fixed hold) can push the trader above it.
 *
 * Missing data never counts as zero PnL (Codex review, AX 20261202-f92837): that would let gaps in
 * the price history manufacture skill. Instead
 * - a trip is *ineligible* when its hold exceeds the period or a price is missing at any of its
 *   real segment entry/exit times; ineligible trips are left out of the real total and every sim;
 * - a control draw with a missing price is redrawn (up to {@link MAX_DRAWS} tries); if every try
 *   misses, that whole sim is invalid and dropped;
 * - fewer than {@link MIN_VALID_SIM_SHARE} valid sims, fewer than `minTrips` eligible trips, or any
 *   non-finite total gives "insufficient-data" and no percentile.
 */

export type SkillVerdict =
  | "not-enough-trades"
  | "insufficient-data"
  | "likely-skill"
  | "maybe-skill"
  | "cant-tell"
  | "likely-luck";

export interface ScoreTraderInput {
  trips: readonly RoundTrip[];
  /** Price of `symbol` at `tsMs`, or null when unknown (e.g. 1-minute candle close). Non-finite or <= 0 counts as missing. */
  priceAt: (symbol: string, tsMs: number) => number | null;
  periodStartMs: number;
  periodEndMs: number;
  /** Number of random-entry controls, default 1000 */
  sims?: number;
  /** RNG seed; same inputs + seed give identical results */
  seed: number;
  /** Taker fee per side as a fraction of notional, default {@link PHOENIX_TAKER_FEE} */
  takerFee?: number;
  /** Below this many trips the verdict is "not-enough-trades" (below this many *eligible* trips, "insufficient-data"), default 15 */
  minTrips?: number;
}

export interface SkillScore {
  /** All closed trips passed in */
  trips: number;
  /** Trips used in the comparison */
  eligibleTrips: number;
  /** Trips left out because their hold is longer than the period */
  ineligibleTooLong: number;
  /** Trips left out because a price was missing at a real segment entry/exit */
  ineligibleNoPrice: number;
  /** Sum of netPnlUsd over all trips (display) */
  allTripsNet: number;
  /** Share of all trips with netPnlUsd > 0 (display); null with no trips */
  winRate: number | null;
  /** Sum of netPnlUsd over eligible trips: the number compared with the controls */
  realTotalNet: number;
  /** Share of valid controls with total net PnL below realTotalNet (ties count half); null unless the data is sufficient */
  percentile: number | null;
  verdict: SkillVerdict;
  /** Statistics over valid controls; null when there are none */
  simMean: number | null;
  simP5: number | null;
  simP50: number | null;
  simP95: number | null;
  sims: number;
  validSims: number;
  /** Control draws repeated because a price was missing */
  redraws: number;
}

/** Relative tolerance under which a control total counts as a tie with the real total. */
const TIE_EPS = 1e-9;
/** Tries per control trip before the sim is declared invalid. */
export const MAX_DRAWS = 20;
/** Minimum share of valid sims for a percentile to be reported. */
export const MIN_VALID_SIM_SHARE = 0.8;

/** mulberry32: small, fast, seedable 32-bit PRNG returning floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Linear-interpolated quantile of an ascending-sorted, non-empty array. */
function quantile(sorted: readonly number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sorted[lo] as number;
  const b = sorted[hi] as number;
  return a + (b - a) * (pos - lo);
}

/** Verdict from a percentile in [0, 1]; thresholds per spec 008 FR-004 as agreed for T003. */
export function skillVerdict(percentile: number, trips: number, minTrips = 15): SkillVerdict {
  if (trips < minTrips) return "not-enough-trades";
  if (!Number.isFinite(percentile)) return "insufficient-data";
  if (percentile >= 0.95) return "likely-skill";
  if (percentile >= 0.75) return "maybe-skill";
  if (percentile > 0.25) return "cant-tell";
  return "likely-luck";
}

function validateTrip(t: RoundTrip): void {
  const bad = () => new RangeError(`scoreTrader: malformed trip on ${t.symbol} at ${t.openTs}`);
  if (!Number.isFinite(t.openTs) || !Number.isFinite(t.holdMs) || t.holdMs < 0) throw bad();
  if (!Number.isFinite(t.notionalUsd) || t.notionalUsd <= 0 || !Number.isFinite(t.netPnlUsd)) throw bad();
  if (t.direction !== "long" && t.direction !== "short") throw bad();
  if (!Array.isArray(t.segments) || t.segments.length === 0) throw bad();
  for (const g of t.segments) {
    if (!Number.isFinite(g.openOffsetMs) || !Number.isFinite(g.closeOffsetMs)) throw bad();
    if (g.openOffsetMs < 0 || g.closeOffsetMs < g.openOffsetMs || g.closeOffsetMs > t.holdMs) throw bad();
    if (!Number.isFinite(g.notionalUsd) || g.notionalUsd <= 0) throw bad();
  }
}

export function scoreTrader({
  trips,
  priceAt,
  periodStartMs,
  periodEndMs,
  sims = 1000,
  seed,
  takerFee = PHOENIX_TAKER_FEE,
  minTrips = 15,
}: ScoreTraderInput): SkillScore {
  if (!Number.isFinite(periodStartMs) || !Number.isFinite(periodEndMs) || periodEndMs <= periodStartMs) {
    throw new RangeError("scoreTrader: period must be finite with periodEndMs > periodStartMs");
  }
  if (!Number.isInteger(sims) || sims < 1) throw new RangeError("scoreTrader: sims must be an integer >= 1");
  if (!Number.isFinite(seed)) throw new RangeError("scoreTrader: seed must be finite");
  if (!Number.isFinite(takerFee) || takerFee < 0) throw new RangeError("scoreTrader: takerFee must be >= 0");
  if (!Number.isInteger(minTrips) || minTrips < 0) throw new RangeError("scoreTrader: minTrips must be >= 0");
  for (const t of trips) validateTrip(t);

  const price = (symbol: string, ts: number): number | null => {
    const p = priceAt(symbol, ts);
    return typeof p === "number" && Number.isFinite(p) && p > 0 ? p : null;
  };
  const span = periodEndMs - periodStartMs;

  // Eligibility is decided once, up front, from the real trips.
  const eligible: RoundTrip[] = [];
  let ineligibleTooLong = 0;
  let ineligibleNoPrice = 0;
  let allTripsNet = 0;
  let wins = 0;
  let realTotalNet = 0;
  for (const t of trips) {
    allTripsNet += t.netPnlUsd;
    if (t.netPnlUsd > 0) wins++;
    if (t.holdMs > span) {
      ineligibleTooLong++;
      continue;
    }
    const priced = t.segments.every(
      (g) =>
        price(t.symbol, t.openTs + g.openOffsetMs) !== null &&
        price(t.symbol, t.openTs + g.closeOffsetMs) !== null,
    );
    if (!priced) {
      ineligibleNoPrice++;
      continue;
    }
    eligible.push(t);
    realTotalNet += t.netPnlUsd;
  }

  const n = trips.length;
  const score: SkillScore = {
    trips: n,
    eligibleTrips: eligible.length,
    ineligibleTooLong,
    ineligibleNoPrice,
    allTripsNet,
    winRate: n === 0 ? null : wins / n,
    realTotalNet,
    percentile: null,
    verdict: n === 0 || n < minTrips ? "not-enough-trades" : "insufficient-data",
    simMean: null,
    simP5: null,
    simP50: null,
    simP95: null,
    sims,
    validSims: 0,
    redraws: 0,
  };
  if (eligible.length === 0) return score;

  const rand = mulberry32(seed);
  const totals: number[] = [];
  let redraws = 0;

  /** Net PnL of trip `t` replayed from `start`, or null if a price is missing. */
  const replay = (t: RoundTrip, start: number): number | null => {
    const sign = t.direction === "long" ? 1 : -1;
    let net = 0;
    for (const g of t.segments) {
      const entry = price(t.symbol, start + g.openOffsetMs);
      const exit = price(t.symbol, start + g.closeOffsetMs);
      if (entry === null || exit === null) return null;
      const qty = g.notionalUsd / entry;
      net += sign * qty * (exit - entry) - takerFee * (g.notionalUsd + qty * exit);
    }
    return net;
  };

  for (let s = 0; s < sims; s++) {
    let total = 0;
    let valid = true;
    for (const t of eligible) {
      const room = span - t.holdMs;
      let net: number | null = null;
      for (let k = 0; k < MAX_DRAWS && net === null; k++) {
        if (k > 0) redraws++;
        net = replay(t, periodStartMs + rand() * room);
      }
      if (net === null) {
        valid = false;
        break;
      }
      total += net;
    }
    if (valid) totals.push(total);
  }

  score.validSims = totals.length;
  score.redraws = redraws;
  if (totals.length === 0) return score;

  let below = 0;
  let sum = 0;
  for (const x of totals) {
    sum += x;
    const tol = TIE_EPS * Math.max(1, Math.abs(x), Math.abs(realTotalNet));
    if (Math.abs(x - realTotalNet) <= tol) below += 0.5;
    else if (x < realTotalNet) below += 1;
  }
  const sorted = [...totals].sort((a, b) => a - b);
  score.simMean = sum / totals.length;
  score.simP5 = quantile(sorted, 0.05);
  score.simP50 = quantile(sorted, 0.5);
  score.simP95 = quantile(sorted, 0.95);

  const finite = Number.isFinite(realTotalNet) && Number.isFinite(sum);
  const enough = eligible.length >= minTrips && totals.length >= MIN_VALID_SIM_SHARE * sims;
  if (n >= minTrips && finite && enough) {
    score.percentile = below / totals.length;
    score.verdict = skillVerdict(score.percentile, n, minTrips);
  }
  return score;
}

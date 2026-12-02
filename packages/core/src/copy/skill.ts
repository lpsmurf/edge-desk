import { PHOENIX_TAKER_FEE } from "../fees.js";
import type { RoundTrip } from "./roundtrips.js";

/**
 * Skill-vs-luck score for a copy-trading candidate (spec 008, FR-003/FR-004).
 *
 * The trader's real total net PnL is compared with `sims` random-entry controls. In each control,
 * every real round trip is replayed with a uniformly random entry time in the scoring period, on
 * the same symbol, in the same direction, with the same entry notional and the same holding time,
 * priced from `priceAt` and charged the taker fee on entry and exit.
 *
 * Why the direction is held fixed: the control should differ from the trader in one thing only,
 * *when* they entered. If directions were randomized, a trader who is simply long in a bull market
 * would beat a control that is half short, and be credited for the market's drift rather than for
 * timing. Keeping each trip's direction means the control earns the same drift, so only entry
 * timing (and exit timing via the fixed hold) can push the trader above it.
 */

export type SkillVerdict = "not-enough-trades" | "likely-skill" | "maybe-skill" | "cant-tell" | "likely-luck";

export interface ScoreTraderInput {
  trips: readonly RoundTrip[];
  /** Price of `symbol` at `tsMs`, or null when unknown (e.g. 1-minute candle close). */
  priceAt: (symbol: string, tsMs: number) => number | null;
  periodStartMs: number;
  periodEndMs: number;
  /** Number of random-entry controls, default 1000 */
  sims?: number;
  /** RNG seed; same inputs + seed give identical results */
  seed: number;
  /** Taker fee per side as a fraction of notional, default {@link PHOENIX_TAKER_FEE} */
  takerFee?: number;
  /** Below this many trips the verdict is "not-enough-trades", default 15 */
  minTrips?: number;
}

export interface SkillScore {
  trips: number;
  /** Sum of the real trips' netPnlUsd */
  realTotalNet: number;
  /** Share of real trips with netPnlUsd > 0; null with no trips */
  winRate: number | null;
  /** Share of controls with total net PnL below the real total (ties count half); null with no trips */
  percentile: number | null;
  verdict: SkillVerdict;
  simMean: number | null;
  simP5: number | null;
  simP50: number | null;
  simP95: number | null;
  sims: number;
  /** Simulated trip draws attempted (sims × trips) */
  draws: number;
  /** Draws skipped because priceAt returned null/non-positive at entry or exit */
  skippedNoPrice: number;
  /** Draws skipped because the trip's hold is longer than the scoring period */
  skippedTooLong: number;
}

/** Relative tolerance under which a control total counts as a tie with the real total. */
const TIE_EPS = 1e-9;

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
  if (percentile >= 0.95) return "likely-skill";
  if (percentile >= 0.75) return "maybe-skill";
  if (percentile > 0.25) return "cant-tell";
  return "likely-luck";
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
  for (const t of trips) {
    if (!(t.holdMs >= 0) || !(t.notionalUsd > 0) || !Number.isFinite(t.netPnlUsd)) {
      throw new RangeError(`scoreTrader: malformed trip on ${t.symbol} at ${t.openTs}`);
    }
  }

  let realTotalNet = 0;
  let wins = 0;
  for (const t of trips) {
    realTotalNet += t.netPnlUsd;
    if (t.netPnlUsd > 0) wins++;
  }
  const n = trips.length;
  const empty: SkillScore = {
    trips: 0,
    realTotalNet: 0,
    winRate: null,
    percentile: null,
    verdict: "not-enough-trades",
    simMean: null,
    simP5: null,
    simP50: null,
    simP95: null,
    sims,
    draws: 0,
    skippedNoPrice: 0,
    skippedTooLong: 0,
  };
  if (n === 0) return empty;

  const rand = mulberry32(seed);
  const span = periodEndMs - periodStartMs;
  const totals = new Array<number>(sims);
  let skippedNoPrice = 0;
  let skippedTooLong = 0;

  for (let s = 0; s < sims; s++) {
    let total = 0;
    for (const t of trips) {
      // Always consume one draw per trip so a skip does not shift later trips' entries.
      const u = rand();
      const room = span - t.holdMs;
      if (room < 0) {
        skippedTooLong++;
        continue;
      }
      const entryTs = periodStartMs + u * room;
      const entry = priceAt(t.symbol, entryTs);
      const exit = priceAt(t.symbol, entryTs + t.holdMs);
      if (entry === null || exit === null || !(entry > 0) || !(exit > 0)) {
        skippedNoPrice++;
        continue;
      }
      const qty = t.notionalUsd / entry;
      const sign = t.direction === "long" ? 1 : -1;
      const gross = sign * qty * (exit - entry);
      const fees = takerFee * (t.notionalUsd + qty * exit);
      total += gross - fees;
    }
    totals[s] = total;
  }

  let below = 0;
  let sum = 0;
  for (const x of totals) {
    sum += x;
    const tol = TIE_EPS * Math.max(1, Math.abs(x), Math.abs(realTotalNet));
    if (Math.abs(x - realTotalNet) <= tol) below += 0.5;
    else if (x < realTotalNet) below += 1;
  }
  const percentile = below / sims;
  const sorted = [...totals].sort((a, b) => a - b);

  return {
    trips: n,
    realTotalNet,
    winRate: wins / n,
    percentile,
    verdict: skillVerdict(percentile, n, minTrips),
    simMean: sum / sims,
    simP5: quantile(sorted, 0.05),
    simP50: quantile(sorted, 0.5),
    simP95: quantile(sorted, 0.95),
    sims,
    draws: sims * n,
    skippedNoPrice,
    skippedTooLong,
  };
}

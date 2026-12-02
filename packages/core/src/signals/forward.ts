/**
 * Forward returns of a directional signal and a seeded random-entry control.
 * Pure: prices come in through a lookup function, nothing is fetched here.
 */

export type SignalDirection = "BULLISH" | "BEARISH";
export type ControlVerdict =
  | "beat-random"
  | "no-better-than-random"
  | "worse-than-random"
  | "not-enough-signals"
  | "insufficient-data";

/** Price of an asset at a time (ms since epoch), or null when no price is known. */
export type PriceAt = (symbol: string, tMs: number) => number | null;

export interface SignalEvent {
  symbol: string;
  tsMs: number;
  direction: SignalDirection;
}

export const DEFAULT_TAKER_FEE = 0.00035;
const MAX_REDRAWS = 20;
const MIN_VALID_SIM_SHARE = 0.8;

/** Small seeded PRNG (mulberry32); returns floats in [0, 1). */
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

function requireFinite(value: number, name: string): void {
  if (!Number.isFinite(value)) throw new Error(`${name} must be a finite number, got ${value}`);
}

/**
 * Net return of entering at `tsMs` and exiting `horizonMs` later, in the signal's direction.
 * Simple (not log) return: `(exit / entry - 1)`, sign-flipped for BEARISH (short), minus
 * 2 x `takerFee` (taker fee paid on entry and on exit, as a fraction of notional).
 * Returns null when either price is missing or not a positive finite number.
 */
export function forwardReturn(
  priceAt: (tMs: number) => number | null,
  tsMs: number,
  horizonMs: number,
  direction: SignalDirection,
  takerFee: number = DEFAULT_TAKER_FEE,
): number | null {
  requireFinite(tsMs, "tsMs");
  requireFinite(horizonMs, "horizonMs");
  requireFinite(takerFee, "takerFee");
  if (horizonMs <= 0) throw new Error(`horizonMs must be positive, got ${horizonMs}`);
  if (takerFee < 0) throw new Error(`takerFee must not be negative, got ${takerFee}`);
  const entry = priceAt(tsMs);
  const exit = priceAt(tsMs + horizonMs);
  if (entry === null || exit === null) return null;
  if (!Number.isFinite(entry) || !Number.isFinite(exit) || entry <= 0 || exit <= 0) return null;
  const simple = exit / entry - 1;
  const signed = direction === "BULLISH" ? simple : -simple;
  return signed - 2 * takerFee;
}

export interface HorizonScore {
  horizonMs: number;
  /** Signals before de-clustering. */
  nRaw: number;
  /** Signals kept after de-clustering AND with a usable forward return; minSignals applies to this. */
  n: number;
  /** Signals dropped for missing prices (after de-clustering). */
  skipped: number;
  meanNet: number | null;
  /** Share of signals with net return > 0. */
  hitRate: number | null;
  controlMean: number | null;
  controlP5: number | null;
  controlP95: number | null;
  /** One-sided p that random entry does at least this well: (#controls >= real + 1) / (valid + 1). */
  pBeat: number | null;
  /** One-sided p that random entry does at most this well: (#controls <= real + 1) / (valid + 1). */
  pWorse: number | null;
  /** Benjamini-Hochberg q-values, filled in by the caller across all cards of a horizon. */
  qBeat: number | null;
  qWorse: number | null;
  /** Share of control means below the real mean (ties count half); 0..1. */
  percentile: number | null;
  validSims: number;
  verdict: ControlVerdict;
}

export interface ScoreSignalTypeInput {
  events: SignalEvent[];
  priceAt: PriceAt;
  horizonsMs: number[];
  periodStartMs: number;
  periodEndMs: number;
  sims?: number;
  seed: number;
  minSignals?: number;
  takerFee?: number;
}

function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sorted[lo] as number;
  const b = sorted[hi] as number;
  return a + (b - a) * (pos - lo);
}

/**
 * Greedy de-clustering per asset: walk events in time order and drop one that starts before
 * the previous kept event's horizon has ended, so kept trades do not overlap.
 */
export function declusterEvents(events: SignalEvent[], horizonMs: number): SignalEvent[] {
  const sorted = [...events].sort((a, b) => a.tsMs - b.tsMs);
  const lastKept = new Map<string, number>();
  const kept: SignalEvent[] = [];
  for (const e of sorted) {
    const prev = lastKept.get(e.symbol);
    if (prev !== undefined && e.tsMs < prev + horizonMs) continue;
    lastKept.set(e.symbol, e.tsMs);
    kept.push(e);
  }
  return kept;
}

/** Benjamini-Hochberg adjusted p-values (q-values), same order as the input. */
export function bhQValues(ps: number[]): number[] {
  const m = ps.length;
  const order = ps.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const q = new Array<number>(m);
  let running = 1;
  for (let k = m; k >= 1; k--) {
    const item = order[k - 1] as { p: number; i: number };
    running = Math.min(running, (item.p * m) / k);
    q[item.i] = running;
  }
  return q;
}

/**
 * Compare the mean net forward return of `events` with entering at random times.
 * Each control simulation redraws every event's entry time uniformly in the period
 * (same asset, direction and horizon); a draw with missing prices is redrawn up to 20 times,
 * and a simulation that still has a gap is dropped. Events are de-clustered first (see
 * declusterEvents), so n counts non-overlapping trades. Under 80% valid simulations the
 * verdict is "insufficient-data".
 */
export function scoreSignalType(input: ScoreSignalTypeInput): HorizonScore[] {
  const { events, priceAt, horizonsMs, periodStartMs, periodEndMs, seed } = input;
  const sims = input.sims ?? 1000;
  const minSignals = input.minSignals ?? 30;
  const takerFee = input.takerFee ?? DEFAULT_TAKER_FEE;
  requireFinite(periodStartMs, "periodStartMs");
  requireFinite(periodEndMs, "periodEndMs");
  requireFinite(seed, "seed");
  if (periodEndMs <= periodStartMs) throw new Error("periodEndMs must be after periodStartMs");
  if (!Number.isInteger(sims) || sims < 1) throw new Error(`sims must be a positive integer, got ${sims}`);
  requireFinite(minSignals, "minSignals");
  for (const e of events) requireFinite(e.tsMs, "event.tsMs");

  const rng = mulberry32(seed);
  const span = periodEndMs - periodStartMs;

  return horizonsMs.map((horizonMs) => {
    requireFinite(horizonMs, "horizonMs");
    const real: number[] = [];
    const kept = declusterEvents(events, horizonMs);
    for (const e of kept) {
      const r = forwardReturn((t) => priceAt(e.symbol, t), e.tsMs, horizonMs, e.direction, takerFee);
      if (r !== null) real.push(r);
    }
    const base: HorizonScore = {
      horizonMs,
      nRaw: events.length,
      n: real.length,
      skipped: kept.length - real.length,
      meanNet: null,
      hitRate: null,
      controlMean: null,
      controlP5: null,
      controlP95: null,
      pBeat: null,
      pWorse: null,
      qBeat: null,
      qWorse: null,
      percentile: null,
      validSims: 0,
      verdict: "not-enough-signals",
    };
    if (real.length === 0) return base;
    const meanNet = real.reduce((a, b) => a + b, 0) / real.length;
    base.meanNet = meanNet;
    base.hitRate = real.filter((r) => r > 0).length / real.length;
    if (real.length < minSignals) return base;

    // Controls mirror the usable real events, so n matches.
    const usable = kept.filter(
      (e) => forwardReturn((t) => priceAt(e.symbol, t), e.tsMs, horizonMs, e.direction, takerFee) !== null,
    );
    const means: number[] = [];
    for (let s = 0; s < sims; s++) {
      let sum = 0;
      let ok = true;
      for (const e of usable) {
        let r: number | null = null;
        for (let attempt = 0; attempt < MAX_REDRAWS && r === null; attempt++) {
          const t = periodStartMs + rng() * span;
          r = forwardReturn((x) => priceAt(e.symbol, x), t, horizonMs, e.direction, takerFee);
        }
        if (r === null) {
          ok = false;
          break;
        }
        sum += r;
      }
      if (ok) means.push(sum / usable.length);
    }
    base.validSims = means.length;
    if (means.length < sims * MIN_VALID_SIM_SHARE) {
      base.verdict = "insufficient-data";
      return base;
    }
    means.sort((a, b) => a - b);
    let below = 0;
    let ties = 0;
    let atLeast = 0;
    let atMost = 0;
    for (const m of means) {
      if (m < meanNet) below++;
      else if (m === meanNet) ties++;
      if (m >= meanNet) atLeast++;
      if (m <= meanNet) atMost++;
    }
    base.pBeat = (atLeast + 1) / (means.length + 1);
    base.pWorse = (atMost + 1) / (means.length + 1);
    const percentile = (below + ties / 2) / means.length;
    base.controlMean = means.reduce((a, b) => a + b, 0) / means.length;
    base.controlP5 = quantile(means, 0.05);
    base.controlP95 = quantile(means, 0.95);
    base.percentile = percentile;
    base.verdict =
      percentile >= 0.95 ? "beat-random" : percentile <= 0.05 ? "worse-than-random" : "no-better-than-random";
    return base;
  });
}

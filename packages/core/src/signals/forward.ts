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
  sims?: number;
  seed: number;
  minSignals?: number;
  takerFee?: number;
  /** Executable entry grid: an entry is the first multiple of this at or after the signal. Default 1h. */
  entryStepMs?: number;
}

function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sorted[lo] as number;
  const b = sorted[hi] as number;
  return a + (b - a) * (pos - lo);
}

/** First executable entry time at or after the signal (next grid open; same instant if on the grid). */
export function entryTime(tsMs: number, entryStepMs: number): number {
  return Math.ceil(tsMs / entryStepMs) * entryStepMs;
}

/**
 * Greedy de-clustering per asset on EXECUTABLE entry times: walk events in entry order and drop
 * one whose entry is before the previous kept entry's horizon has ended (so kept trades do not
 * overlap, and two signals snapping to the same hour count once).
 */
export function declusterEvents(
  events: SignalEvent[],
  horizonMs: number,
  entryStepMs = 3_600_000,
): SignalEvent[] {
  const sorted = events
    .map((e) => ({ e, entry: entryTime(e.tsMs, entryStepMs) }))
    .sort((a, b) => a.entry - b.entry || a.e.tsMs - b.e.tsMs);
  const lastKept = new Map<string, number>();
  const kept: SignalEvent[] = [];
  for (const { e, entry } of sorted) {
    const prev = lastKept.get(e.symbol);
    if (prev !== undefined && entry < prev + horizonMs) continue;
    lastKept.set(e.symbol, entry);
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
 * Compare the mean net forward return of `events` with a synchronized time-shift control.
 *
 * Events are de-clustered on executable entry times (declusterEvents); n counts non-overlapping
 * trades. The group's active window is [first entry, last entry + horizon]. Each control
 * simulation draws ONE circular shift k (in whole entry steps) and applies it to ALL events
 * together: newEntry = firstEntry + ((entry - firstEntry) / step + k) mod nSteps * step, where
 * nSteps spans first to last entry. Every event keeps its asset, direction and horizon, so
 * cross-asset and temporal dependence among the events is preserved. A shift with a missing
 * price is redrawn up to 20 times, then that simulation is dropped; under 80% valid simulations
 * the verdict is "insufficient-data". A degenerate window (one entry time, or first-to-last
 * entry shorter than the horizon) gives "not-enough-signals".
 */
export function scoreSignalType(input: ScoreSignalTypeInput): HorizonScore[] {
  const { events, priceAt, horizonsMs, seed } = input;
  const sims = input.sims ?? 1000;
  const minSignals = input.minSignals ?? 30;
  const takerFee = input.takerFee ?? DEFAULT_TAKER_FEE;
  const step = input.entryStepMs ?? 3_600_000;
  requireFinite(seed, "seed");
  requireFinite(step, "entryStepMs");
  if (step <= 0) throw new Error(`entryStepMs must be positive, got ${step}`);
  if (!Number.isInteger(sims) || sims < 1) throw new Error(`sims must be a positive integer, got ${sims}`);
  requireFinite(minSignals, "minSignals");
  for (const e of events) requireFinite(e.tsMs, "event.tsMs");

  const rng = mulberry32(seed);

  return horizonsMs.map((horizonMs) => {
    requireFinite(horizonMs, "horizonMs");
    const kept = declusterEvents(events, horizonMs, step);
    const rows: { e: SignalEvent; entry: number; r: number }[] = [];
    for (const e of kept) {
      const entry = entryTime(e.tsMs, step);
      const r = forwardReturn((t) => priceAt(e.symbol, t), entry, horizonMs, e.direction, takerFee);
      if (r !== null) rows.push({ e, entry, r });
    }
    const base: HorizonScore = {
      horizonMs,
      nRaw: events.length,
      n: rows.length,
      skipped: kept.length - rows.length,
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
    if (rows.length === 0) return base;
    const meanNet = rows.reduce((a, b) => a + b.r, 0) / rows.length;
    base.meanNet = meanNet;
    base.hitRate = rows.filter((x) => x.r > 0).length / rows.length;
    if (rows.length < minSignals) return base;

    const first = Math.min(...rows.map((x) => x.entry));
    const last = Math.max(...rows.map((x) => x.entry));
    if (last - first < horizonMs) return base; // degenerate window
    const nSteps = Math.round((last - first) / step) + 1;
    if (nSteps < 2) return base;
    const offsets = rows.map((x) => Math.round((x.entry - first) / step));

    const means: number[] = [];
    for (let s = 0; s < sims; s++) {
      let mean: number | null = null;
      for (let attempt = 0; attempt < MAX_REDRAWS && mean === null; attempt++) {
        const k = Math.floor(rng() * nSteps);
        let sum = 0;
        let ok = true;
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i] as { e: SignalEvent };
          const t = first + (((offsets[i] as number) + k) % nSteps) * step;
          const r = forwardReturn((x) => priceAt(row.e.symbol, x), t, horizonMs, row.e.direction, takerFee);
          if (r === null) {
            ok = false;
            break;
          }
          sum += r;
        }
        if (ok) mean = sum / rows.length;
      }
      if (mean !== null) means.push(mean);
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
    // Provisional: single-test verdict. Callers testing many cards replace it using q-values.
    base.verdict =
      percentile >= 0.95 ? "beat-random" : percentile <= 0.05 ? "worse-than-random" : "no-better-than-random";
    return base;
  });
}

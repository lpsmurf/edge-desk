import { fairYes } from "../updown.js";
import { realizedVolAnnualized } from "../volatility.js";

const MINUTE_MS = 60_000;

/** One 1-minute candle covering [t, t + 60 s). */
export interface Candle1m {
  /** Start of the minute, ms since epoch (UTC). */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** false for the still-forming bar; such bars are never used. */
  isFinal: boolean;
}

export interface UpDownWindow {
  startMs: number;
  closeMs: number;
}

/**
 * Every Up/Down window of `lengthMin` minutes lying fully inside [fromMs, toMs].
 * Window starts are UTC multiples of the length (e.g. :00, :15, :30, :45 for 15 minutes).
 */
export function enumerateWindows(fromMs: number, toMs: number, lengthMin: number): UpDownWindow[] {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
    throw new RangeError("enumerateWindows: bounds must be finite");
  }
  if (!Number.isInteger(lengthMin) || lengthMin <= 0) {
    throw new RangeError("enumerateWindows: lengthMin must be a positive integer");
  }
  const len = lengthMin * MINUTE_MS;
  const out: UpDownWindow[] = [];
  for (let start = Math.ceil(fromMs / len) * len; start + len <= toMs; start += len) {
    out.push({ startMs: start, closeMs: start + len });
  }
  return out;
}

const OFFSETS: Record<number, readonly number[]> = { 60: [45, 30, 15, 5], 15: [10, 5, 2] };

/** Minutes before close at which a window is evaluated (plan.md). Throws for other lengths. */
export function evaluationOffsets(lengthMin: number): number[] {
  const offsets = OFFSETS[lengthMin];
  if (!offsets) throw new RangeError(`evaluationOffsets: no offsets for ${lengthMin}-minute windows`);
  return [...offsets];
}

export interface EvaluateWindowInput {
  /** 1-minute candles sorted by `t` ascending, one per minute (gaps allowed; they cause a skip). */
  candles: Candle1m[];
  windowStartMs: number;
  lengthMin: number;
  minutesBeforeClose: number;
  /** Number of closed candles for σ, ending at the evaluation minute. Default 120. */
  volLookback?: number;
  /** Settlement TWAP passed to fairYes. Default 60. */
  twapSec?: number;
}

export interface WindowEvaluation {
  pYes: number;
  S: number;
  K: number;
  sigma: number;
  tauSec: number;
  outcomeUp: boolean;
}

export type WindowSkipReason = "missing-candle" | "not-final" | "invalid-price" | "open-not-known";

/** Binary search for the candle starting at `t`. */
function candleAt(candles: Candle1m[], t: number): Candle1m | undefined {
  let lo = 0;
  let hi = candles.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const c = candles[mid] as Candle1m;
    if (c.t === t) return c;
    if (c.t < t) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}

const ohlcAvg = (c: Candle1m): number => (c.o + c.h + c.l + c.c) / 4;
const priceOk = (c: Candle1m): boolean => [c.o, c.h, c.l, c.c].every((x) => Number.isFinite(x) && x > 0);

/**
 * Backtest one Up/Down window at `minutesBeforeClose` minutes before close, with no lookahead.
 *
 * Let E = close − minutesBeforeClose. The prediction only reads candles that ended at or before E:
 * - σ: realized vol of the closes of the `volLookback` candles covering [E − volLookback min, E).
 * - S: close of the candle covering [E − 1 min, E).
 * - K: OHLC average of the candle covering [windowStart − 1 min, windowStart), the pre-open minute.
 *   World resolves Up/Down from Chainlink 60 s TWAP values at the open and close timestamps
 *   (docs.world.xyz market-resolution, up-down). ASSUMPTION: both are TRAILING averages, i.e. the
 *   TWAP at time t covers [t − 60 s, t]. The 1-minute OHLC average is our proxy for that (FR-004).
 *   This candle ends at the window start, so it is always known by E.
 * The outcome reads the candle covering [close − 1 min, close), the trailing minute at close:
 * up iff its OHLC average ≥ K (ties go up, matching "close ≥ open").
 * Any required candle missing or not final → skipped, never guessed.
 */
export function evaluateWindow({
  candles,
  windowStartMs,
  lengthMin,
  minutesBeforeClose,
  volLookback = 120,
  twapSec = 60,
}: EvaluateWindowInput): WindowEvaluation | { skipped: WindowSkipReason } {
  if (!Number.isInteger(volLookback) || volLookback < 3) {
    throw new RangeError("evaluateWindow: volLookback must be an integer >= 3");
  }
  const closeMs = windowStartMs + lengthMin * MINUTE_MS;
  const evalMs = closeMs - minutesBeforeClose * MINUTE_MS;
  // The pre-open candle ends at the window start, so only E after the open matters.
  if (!(evalMs >= windowStartMs) || !(minutesBeforeClose > 0)) return { skipped: "open-not-known" };

  const pick = (t: number): Candle1m | WindowSkipReason => {
    const c = candleAt(candles, t);
    if (!c) return "missing-candle";
    if (!c.isFinal) return "not-final";
    if (!priceOk(c)) return "invalid-price";
    return c;
  };

  const closes: number[] = [];
  for (let k = volLookback; k >= 1; k--) {
    const c = pick(evalMs - k * MINUTE_MS);
    if (typeof c === "string") return { skipped: c };
    closes.push(c.c);
  }
  const openCandle = pick(windowStartMs - MINUTE_MS);
  if (typeof openCandle === "string") return { skipped: openCandle };
  const settleCandle = pick(closeMs - MINUTE_MS);
  if (typeof settleCandle === "string") return { skipped: settleCandle };

  const S = closes[closes.length - 1] as number;
  const K = ohlcAvg(openCandle);
  const sigma = realizedVolAnnualized(closes, 1);
  const tauSec = minutesBeforeClose * 60;
  const { pYes } = fairYes({ S, K, tauSec, sigmaAnnual: sigma, twapSec });
  return { pYes, S, K, sigma, tauSec, outcomeUp: ohlcAvg(settleCandle) >= K };
}

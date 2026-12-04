const MINUTES_PER_YEAR = 525_600;

/**
 * Annualized realized volatility from candle closes (log returns, sample stdev),
 * never below `floor`. The caller must drop the still-forming last candle first.
 * Throws if fewer than 3 closes (needs >= 2 returns) or any close is not positive.
 */
export function realizedVolAnnualized(closes: number[], minutesPerBar: number, floor = 0.1): number {
  if (closes.length < 3) throw new Error(`Need at least 3 closes, got ${closes.length}`);
  const returns: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    const prev = closes[i - 1] as number;
    const cur = closes[i] as number;
    if (!(prev > 0) || !(cur > 0)) throw new Error("Closes must be positive");
    returns.push(Math.log(cur / prev));
  }
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, r) => a + (r - mean) ** 2, 0) / (returns.length - 1);
  const annualized = Math.sqrt(variance) * Math.sqrt(MINUTES_PER_YEAR / minutesPerBar);
  return Math.max(annualized, floor);
}

/** Long-window volatility for horizons over a day (spec 013 FR-002): 14 days of hourly closes. */
export const LONG_VOL_WINDOW_HOURS = 14 * 24;

export interface LongWindowVol {
  sigmaAnnual: number;
  /** Closed 1h candles used (closes, so returns = bars − 1). */
  bars: number;
  window: string;
}

/**
 * Annualised realized vol from closed hourly closes, oldest first, using the last
 * LONG_VOL_WINDOW_HOURS + 1 closes (336 hourly returns = 14 days). Needs the full window:
 * throws when fewer closes are given, so a short history is never passed off as 14 days.
 */
export function longWindowVolAnnualized(hourlyCloses: number[], floor = 0.1): LongWindowVol {
  const need = LONG_VOL_WINDOW_HOURS + 1;
  if (hourlyCloses.length < need) {
    throw new Error(`Need ${need} hourly closes for a 14-day window, got ${hourlyCloses.length}`);
  }
  const used = hourlyCloses.slice(-need);
  return {
    sigmaAnnual: realizedVolAnnualized(used, 60, floor),
    bars: used.length,
    window: `14 d of closed 1h candles (${LONG_VOL_WINDOW_HOURS} hourly returns)`,
  };
}

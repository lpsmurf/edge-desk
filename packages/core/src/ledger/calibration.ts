/** A scored prediction: predicted P(up) and what happened. Calibration-point events fit this shape. */
export interface ScoredPoint {
  pYes: number;
  outcomeUp: boolean;
}

export interface CalibrationRow {
  lo: number;
  hi: number;
  count: number;
  /** null when the bucket is empty */
  meanP: number | null;
  /** null when the bucket is empty */
  realizedRate: number | null;
}

/** Brier score of always predicting 0.5. */
export const BRIER_BASELINE = 0.25;

function checkPoints(points: ScoredPoint[], fn: string): void {
  if (points.length === 0) throw new RangeError(`${fn}: no points`);
  for (const p of points) {
    if (!Number.isFinite(p.pYes) || p.pYes < 0 || p.pYes > 1) {
      throw new RangeError(`${fn}: pYes must be in [0, 1], got ${p.pYes}`);
    }
  }
}

/** Brier score = mean((p − y)²), y = 1 if up. Lower is better; 0.25 for always 0.5. Throws on no points. */
export function brier(points: ScoredPoint[]): number {
  checkPoints(points, "brier");
  return points.reduce((s, p) => s + (p.pYes - (p.outcomeUp ? 1 : 0)) ** 2, 0) / points.length;
}

/**
 * Mean log loss = −mean(y·ln p + (1 − y)·ln(1 − p)), with p clamped to [eps, 1 − eps] so a confident
 * miss costs a large but finite amount. ln 2 ≈ 0.693 for always 0.5. Throws on no points.
 */
export function logLoss(points: ScoredPoint[], eps = 1e-6): number {
  checkPoints(points, "logLoss");
  if (!(eps > 0 && eps < 0.5)) throw new RangeError("logLoss: eps must be in (0, 0.5)");
  const sum = points.reduce((s, p) => {
    const q = Math.min(Math.max(p.pYes, eps), 1 - eps);
    return s - (p.outcomeUp ? Math.log(q) : Math.log(1 - q));
  }, 0);
  return sum / points.length;
}

/**
 * Calibration table: buckets [lo, hi) of width `bucketWidth` over [0, 1] (the last bucket includes 1),
 * each with count, mean predicted p and realized up-rate. Every bucket is returned, empty ones with nulls.
 * `bucketWidth` must divide 1 evenly (e.g. 0.1, 0.05, 0.2).
 */
export function calibrationTable(points: ScoredPoint[], bucketWidth = 0.1): CalibrationRow[] {
  const n = Math.round(1 / bucketWidth);
  if (!(bucketWidth > 0) || n < 1 || Math.abs(n * bucketWidth - 1) > 1e-9) {
    throw new RangeError("calibrationTable: bucketWidth must divide 1 evenly");
  }
  if (points.length > 0) checkPoints(points, "calibrationTable");
  const sums = Array.from({ length: n }, () => ({ count: 0, p: 0, up: 0 }));
  for (const pt of points) {
    // Small epsilon so 0.3 lands in [0.3, 0.4) despite 0.3 * 10 rounding below 3 in some cases.
    const i = Math.min(n - 1, Math.floor(pt.pYes * n + 1e-9));
    const b = sums[i] as { count: number; p: number; up: number };
    b.count++;
    b.p += pt.pYes;
    if (pt.outcomeUp) b.up++;
  }
  return sums.map((b, i) => ({
    lo: i / n,
    hi: (i + 1) / n,
    count: b.count,
    meanP: b.count > 0 ? b.p / b.count : null,
    realizedRate: b.count > 0 ? b.up / b.count : null,
  }));
}

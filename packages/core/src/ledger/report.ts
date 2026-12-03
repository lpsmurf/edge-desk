import { BRIER_BASELINE, brier, type CalibrationRow, calibrationTable, logLoss } from "./calibration.js";
import type { CalibrationPointEvent, LedgerEvent } from "./events.js";

export interface LedgerSummary {
  calibration: {
    n: number;
    brier: number | null;
    baseline: number;
    logLoss: number | null;
    table: CalibrationRow[];
  };
  entries: {
    opened: number;
    /** opened and not yet closed */
    open: number;
    /** closed by resolution (void excluded) */
    resolved: number;
    void: number;
    wins: number;
    /** wins / resolved; null when nothing resolved */
    hitRate: number | null;
    /** net of fees, cash; voids count 0 */
    totalPnl: number;
    /** totalPnl / resolved; null when nothing resolved */
    meanPnl: number | null;
    /** mean CLV over resolved entries that have one, price points */
    meanClv: number | null;
    clvCount: number;
  };
  basis: {
    n: number;
    meanDiff: number | null;
    meanAbsDiff: number | null;
    maxAbsDiff: number | null;
    byAsset: { asset: string; n: number; meanDiff: number }[];
  };
}

const mean = (xs: number[]): number | null =>
  xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;

/** Calibration points with repeated ids (reruns on the same ledger) counted once; first wins. */
export function uniqueCalibrationPoints(events: readonly LedgerEvent[]): CalibrationPointEvent[] {
  const seen = new Set<string>();
  return events.flatMap((e) => {
    if (e.type !== "calibration-point") return [];
    if (e.id !== undefined) {
      if (seen.has(e.id)) return [];
      seen.add(e.id);
    }
    return [e];
  });
}

/** Everything the report claims, computed from ledger events only (FR-007). */
export function summarizeLedger(events: readonly LedgerEvent[]): LedgerSummary {
  const points = uniqueCalibrationPoints(events);
  const opened = events.flatMap((e) => (e.type === "entry-opened" ? [e] : []));
  const closed = events.flatMap((e) => (e.type === "entry-closed" ? [e] : []));
  const obs = events.flatMap((e) => (e.type === "basis-observation" ? [e] : []));

  const resolved = closed.filter((c) => !c.void);
  const wins = resolved.filter((c) => c.payout > 0).length;
  const totalPnl = closed.reduce((s, c) => s + c.pnl, 0);
  const clvs = resolved.flatMap((c) => (c.clv === null ? [] : [c.clv]));
  const closedKeys = new Set(closed.map((c) => `${c.marketTicker}:${c.outcome}`));
  const openCount = new Set(
    opened.map((o) => `${o.marketTicker}:${o.outcome}`).filter((k) => !closedKeys.has(k)),
  ).size;

  const assets = [...new Set(obs.map((o) => o.asset))].sort();
  return {
    calibration: {
      n: points.length,
      brier: points.length > 0 ? brier(points) : null,
      baseline: BRIER_BASELINE,
      logLoss: points.length > 0 ? logLoss(points) : null,
      table: calibrationTable(points),
    },
    entries: {
      opened: opened.length,
      open: openCount,
      resolved: resolved.length,
      void: closed.length - resolved.length,
      wins,
      hitRate: resolved.length > 0 ? wins / resolved.length : null,
      totalPnl,
      meanPnl: resolved.length > 0 ? totalPnl / resolved.length : null,
      meanClv: mean(clvs),
      clvCount: clvs.length,
    },
    basis: {
      n: obs.length,
      meanDiff: mean(obs.map((o) => o.diff)),
      meanAbsDiff: mean(obs.map((o) => Math.abs(o.diff))),
      maxAbsDiff: obs.length > 0 ? Math.max(...obs.map((o) => Math.abs(o.diff))) : null,
      byAsset: assets.map((asset) => {
        const sel = obs.filter((o) => o.asset === asset);
        return { asset, n: sel.length, meanDiff: mean(sel.map((o) => o.diff)) as number };
      }),
    },
  };
}

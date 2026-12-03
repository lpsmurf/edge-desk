import { brier, type CalibrationRow, calibrationTable, type ScoredPoint } from "./calibration.js";

/** Rows at or above this YES spread are flagged "wide": the World mid is unreliable there. */
export const WIDE_SPREAD = 0.2;
/** Model and World must differ by at least this much for the closing-line (CLV) check. */
export const CLV_MIN_GAP = 0.05;
/** Fewer settled markets than this: numbers are shown but no claim is made. */
export const MIN_MARKETS = 30;
/** Rows of one market are this far apart (seconds). */
export const ROW_STEP_SEC = 300;

/** One 5-minute quote row of one settled market, with the model value computed by the caller. */
export interface WorldCalibrationRow {
  ticker: string;
  /** Row time, seconds since epoch. */
  ts: number;
  /** World YES mid; null when the quotes are missing. */
  worldMid: number | null;
  /** Model fair YES; null when the Phoenix candles had a gap. */
  modelYes: number | null;
  /** YES spread > 0.20. */
  wide: boolean;
  outcomeUp: boolean;
}

export interface ClvStats {
  /** Rows with |model − World mid| ≥ 0.05 and a later mid to compare with. */
  n: number;
  toward: number;
  away: number;
  flat: number;
  /** toward / n; null when n = 0. */
  shareToward: number | null;
  /** Mean of (later mid − mid) signed so that + means toward the model; null when n = 0. */
  meanMove: number | null;
}

export interface SubsetScore {
  rows: number;
  /** Distinct markets with at least one scored row: the effective sample. */
  markets: number;
  brierModel: number | null;
  brierWorld: number | null;
  bucketsModel: CalibrationRow[];
  bucketsWorld: CalibrationRow[];
  clvNextRow: ClvStats;
  clvLastRow: ClvStats;
}

export interface WorldCalibrationReport {
  label: string;
  /** How Phoenix spot was adjusted toward Chainlink: none, fixed, open-minute, leave-one-out. */
  basisMethod: string;
  /** "small sample, no claim" when under 30 markets, else "N >= 30 markets; rows within a market are correlated, no significance claimed". */
  sampleNote: string;
  smallSample: boolean;
  markets: number;
  /** ISO dates (UTC) of the first and last row. */
  dataFrom: string | null;
  dataTo: string | null;
  rowsTotal: number;
  rowsScored: number;
  rowsSkipped: { missingQuote: number; missingModel: number };
  all: SubsetScore;
  nonWide: SubsetScore;
}

const day = (sec: number): string => new Date(sec * 1000).toISOString().slice(0, 10);

function clvStats(moves: number[]): ClvStats {
  const n = moves.length;
  const toward = moves.filter((m) => m > 0).length;
  const away = moves.filter((m) => m < 0).length;
  return {
    n,
    toward,
    away,
    flat: n - toward - away,
    shareToward: n > 0 ? toward / n : null,
    meanMove: n > 0 ? moves.reduce((s, m) => s + m, 0) / n : null,
  };
}

/** Signed move of `later` from `from`, positive when it goes the way the model points. */
const moveToward = (from: number, later: number, model: number): number =>
  (later - from) * Math.sign(model - from);

function scoreSubset(rows: WorldCalibrationRow[], keep: (r: WorldCalibrationRow) => boolean): SubsetScore {
  const byMarket = new Map<string, WorldCalibrationRow[]>();
  for (const r of [...rows].sort((a, b) => a.ticker.localeCompare(b.ticker) || a.ts - b.ts)) {
    const list = byMarket.get(r.ticker) ?? [];
    list.push(r);
    byMarket.set(r.ticker, list);
  }
  const model: ScoredPoint[] = [];
  const world: ScoredPoint[] = [];
  const nextMoves: number[] = [];
  const lastMoves: number[] = [];
  const marketsSeen = new Set<string>();
  for (const [ticker, list] of byMarket) {
    // The last row before close that has a quote: the closing line.
    const last = [...list].reverse().find((r) => r.worldMid !== null);
    list.forEach((r, i) => {
      if (r.worldMid === null || r.modelYes === null || !keep(r)) return;
      marketsSeen.add(ticker);
      model.push({ pYes: r.modelYes, outcomeUp: r.outcomeUp });
      world.push({ pYes: r.worldMid, outcomeUp: r.outcomeUp });
      if (Math.abs(r.modelYes - r.worldMid) < CLV_MIN_GAP) return;
      const next = list[i + 1];
      if (next && next.ts - r.ts === ROW_STEP_SEC && next.worldMid !== null) {
        nextMoves.push(moveToward(r.worldMid, next.worldMid, r.modelYes));
      }
      if (last && last.ts > r.ts && last.worldMid !== null) {
        lastMoves.push(moveToward(r.worldMid, last.worldMid, r.modelYes));
      }
    });
  }
  return {
    rows: model.length,
    markets: marketsSeen.size,
    brierModel: model.length > 0 ? brier(model) : null,
    brierWorld: world.length > 0 ? brier(world) : null,
    bucketsModel: calibrationTable(model, 0.1),
    bucketsWorld: calibrationTable(world, 0.1),
    clvNextRow: clvStats(nextMoves),
    clvLastRow: clvStats(lastMoves),
  };
}

/**
 * Model vs World mid vs outcome on recorded World quotes (spec 015). Pure and deterministic.
 * Brier and reliability buckets reuse ledger/calibration.ts. Rows without a mid or a model value are
 * counted and left out of every score. The effective sample is the number of markets, not rows:
 * rows inside one market share one outcome and are strongly correlated, so no significance is claimed.
 */
export function scoreWorldCalibration(
  rows: WorldCalibrationRow[],
  basisMethod = "none",
): WorldCalibrationReport {
  const missingQuote = rows.filter((r) => r.worldMid === null).length;
  const missingModel = rows.filter((r) => r.worldMid !== null && r.modelYes === null).length;
  const all = scoreSubset(rows, () => true);
  const nonWide = scoreSubset(rows, (r) => !r.wide);
  const scoredRows = rows.filter((r) => r.worldMid !== null && r.modelYes !== null);
  const markets = all.markets;
  const stamps = scoredRows.map((r) => r.ts);
  const dataFrom = stamps.length > 0 ? day(Math.min(...stamps)) : null;
  const dataTo = stamps.length > 0 ? day(Math.max(...stamps)) : null;
  const smallSample = markets < MIN_MARKETS;
  const dates = dataFrom === null ? "no data" : dataFrom === dataTo ? dataFrom : `${dataFrom} to ${dataTo}`;
  return {
    label: `recorded World quotes, ${markets} markets, ${dates}${basisMethod === "none" ? "" : `; basis ${basisMethod}`}`,
    basisMethod,
    sampleNote: smallSample
      ? "small sample, no claim"
      : `${markets} markets; rows within a market are correlated, so the market count is the effective sample and no significance is claimed`,
    smallSample,
    markets,
    dataFrom,
    dataTo,
    rowsTotal: rows.length,
    rowsScored: all.rows,
    rowsSkipped: { missingQuote, missingModel },
    all,
    nonWide,
  };
}

/** Phoenix minus Chainlink at a market's open: Phoenix close of the minute ending at open, minus World open price. Known at open. */
export const openBasisUsd = (phoenixCloseAtOpen: number, worldOpenUsd: number): number =>
  phoenixCloseAtOpen - worldOpenUsd;

export interface BasisStats {
  n: number;
  mean: number;
  sd: number;
  min: number;
  max: number;
}

/** Mean, sample sd, min and max of per-market basis values. Throws on no values. */
export function basisStats(values: number[]): BasisStats {
  if (values.length === 0) throw new RangeError("basisStats: no values");
  const n = values.length;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  return { n, mean, sd, min: Math.min(...values), max: Math.max(...values) };
}

/** Leave-one-out fixed basis: for each index, the mean of all the other values. Needs at least 2 values. */
export function leaveOneOutMeans(values: number[]): number[] {
  if (values.length < 2) throw new RangeError("leaveOneOutMeans: need at least 2 values");
  const total = values.reduce((a, b) => a + b, 0);
  return values.map((v) => (total - v) / (values.length - 1));
}

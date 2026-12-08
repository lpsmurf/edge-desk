// GET /api/world-calibration and /api/world-mm-sim: the reports `world-calibration --basis=open` and
// `world-mm-sim` print (specs 015 T004, 017 T004), computed from the committed World recordings.
// Read-only and deterministic: no network, no ledger writes. Computed once per server and cached.
import { join } from "node:path";
import {
  type BasisStats,
  basisStats,
  type CalibrationRow,
  type ClvStats,
  MIN_MARKETS,
  type SubsetScore,
  scoreWorldCalibration,
} from "@edge-desk/core";
import {
  buildMmSimReport,
  buildRows,
  displayPath,
  type FillRule,
  loadMarkets,
  loadPhoenix,
  openBases,
  PHOENIX_FILE,
  type PhoenixFile,
  type SimTotals,
  type WorldMarketFile,
} from "@edge-desk/recorder";

export const CALIBRATION_COMMAND =
  "pnpm --filter @edge-desk/recorder world-calibration --in services/recorder/fixtures/world-history --basis=open";
export const MM_SIM_COMMAND =
  "pnpm --filter @edge-desk/recorder world-mm-sim --in services/recorder/fixtures/world-history";
const BASIS_METHOD = "open-minute (per market, known at open)";

export interface RecordingTimes {
  /** Min / max `read_at` of the market files (when the World MCP reads were made); null when absent. */
  recordedFrom: string | null;
  recordedTo: string | null;
  phoenix: { source: string; fetchedAt: string; candles: number };
}

export interface CalibrationSubset {
  rows: number;
  markets: number;
  brierModel: number | null;
  brierWorld: number | null;
  bucketsModel: CalibrationRow[];
  bucketsWorld: CalibrationRow[];
  clvNextRow: ClvStats;
  clvLastRow: ClvStats;
}

export type WorldCalibrationResponse =
  | ({
      available: true;
      /** "recorded World quotes, <n> markets, <from> to <to>; basis ..." */
      label: string;
      kind: "backtest";
      /** Repo-relative directory of the recorded files. */
      source: string;
      command: string;
      sampleNote: string;
      smallSample: boolean;
      markets: number;
      /** Bucket comparison is shown only at or above this many markets (spec 015 FR-003). */
      minMarkets: number;
      dataFrom: string | null;
      dataTo: string | null;
      rowsTotal: number;
      rowsScored: number;
      rowsSkipped: { missingQuote: number; missingModel: number };
      basisMethod: string;
      /** Phoenix minus World open price (USD) per market, at the open minute. */
      basis: BasisStats;
      /** Model Brier (all rows) with no basis applied, for context. */
      brierModelNoBasis: number | null;
      /** One honest sentence on model vs World (calibrationReading). */
      reading: string;
      all: CalibrationSubset;
      nonWide: CalibrationSubset;
    } & RecordingTimes)
  | { available: false; reason: string; command: string };

export interface MmSimRunSummary {
  k: number;
  spreadMultiplier: number;
  fillRule: FillRule;
  fillRuleLabel: string;
  captureShare: number | null;
  totals: SimTotals;
}

export type WorldMmSimResponse =
  | ({
      available: true;
      /** "simulation, recorded World data, <n> markets, <from> to <to>" */
      label: string;
      kind: "simulation";
      source: string;
      command: string;
      notes: string[];
      dataFrom: string;
      dataTo: string;
      basisMethod: string;
      marketsWithoutBasis: string[];
      quoteParams: {
        k: number;
        floorHalfSpread: number;
        size: number;
        inventoryLimit: number;
        quoteIntervalSec: number;
      };
      fillRuleNotes: Record<FillRule, string>;
      runs: MmSimRunSummary[];
    } & RecordingTimes)
  | { available: false; reason: string; command: string };

interface Loaded {
  markets: WorldMarketFile[];
  phoenix: PhoenixFile;
}

async function loadDir(dir: string): Promise<Loaded> {
  const markets = await loadMarkets(dir);
  if (markets.length === 0) throw new Error("no World market files found");
  return { markets, phoenix: await loadPhoenix(join(dir, PHOENIX_FILE)) };
}

function recordingTimes({ markets, phoenix }: Loaded): RecordingTimes {
  const reads = markets
    .map((m) => m.read_at)
    .filter((r): r is string => typeof r === "string" && Number.isFinite(Date.parse(r)))
    .sort();
  return {
    recordedFrom: reads[0] ?? null,
    recordedTo: reads[reads.length - 1] ?? null,
    phoenix: { source: phoenix.source, fetchedAt: phoenix.fetchedAt, candles: phoenix.coverage.count },
  };
}

const subset = (s: SubsetScore): CalibrationSubset => ({
  rows: s.rows,
  markets: s.markets,
  brierModel: s.brierModel,
  brierWorld: s.brierWorld,
  bucketsModel: s.bucketsModel,
  bucketsWorld: s.bucketsWorld,
  clvNextRow: s.clvNextRow,
  clvLastRow: s.clvLastRow,
});

/** The `world-calibration --basis=open` report (plus the no-basis model Brier) from the files in `dir`. */
export async function computeWorldCalibration(dir: string): Promise<WorldCalibrationResponse> {
  const loaded = await loadDir(dir);
  const { markets, phoenix } = loaded;
  const bases = openBases(markets, phoenix.candles);
  const report = scoreWorldCalibration(
    buildRows(markets, phoenix.candles, (m) => bases.get(m.ticker)),
    BASIS_METHOD,
  );
  const noBasis = scoreWorldCalibration(buildRows(markets, phoenix.candles, 0), "none");
  const vals = markets.map((m) => bases.get(m.ticker)).filter((v): v is number => v !== undefined);
  const reading = calibrationReading({ markets: report.markets, minMarkets: MIN_MARKETS, all: report.all });
  return {
    available: true,
    label: report.label,
    kind: "backtest",
    source: displayPath(dir),
    command: CALIBRATION_COMMAND,
    sampleNote: report.sampleNote,
    smallSample: report.smallSample,
    markets: report.markets,
    minMarkets: MIN_MARKETS,
    dataFrom: report.dataFrom,
    dataTo: report.dataTo,
    rowsTotal: report.rowsTotal,
    rowsScored: report.rowsScored,
    rowsSkipped: report.rowsSkipped,
    basisMethod: report.basisMethod,
    basis: basisStats(vals),
    brierModelNoBasis: noBasis.all.brierModel,
    reading,
    all: subset(report.all),
    nonWide: subset(report.nonWide),
    ...recordingTimes(loaded),
  };
}

/** The `world-mm-sim` runs (totals per k × fill rule) from the files in `dir`; per-fill lists are left out. */
export async function computeWorldMmSim(dir: string): Promise<WorldMmSimResponse> {
  const loaded = await loadDir(dir);
  const r = buildMmSimReport(loaded.markets, loaded.phoenix);
  const p = r.baseParams;
  return {
    available: true,
    label: r.label,
    kind: "simulation",
    source: displayPath(dir),
    command: MM_SIM_COMMAND,
    notes: r.notes,
    dataFrom: r.dataFrom,
    dataTo: r.dataTo,
    basisMethod: r.basisMethod,
    marketsWithoutBasis: r.marketsWithoutBasis,
    quoteParams: {
      k: p.k,
      floorHalfSpread: p.floorHalfSpread,
      size: p.size,
      inventoryLimit: p.inventoryLimit,
      quoteIntervalSec: p.quoteIntervalSec,
    },
    fillRuleNotes: r.fillRuleNotes,
    runs: r.runs.map((run) => ({
      k: run.result.params.k,
      spreadMultiplier: run.spreadMultiplier,
      fillRule: run.result.fillRule,
      fillRuleLabel: run.result.fillRuleLabel,
      captureShare: run.result.captureShare,
      totals: run.result.totals,
    })),
    // The report's own recording times (same files), so both endpoints agree.
    recordedFrom: r.recordedFrom,
    recordedTo: r.recordedTo,
    phoenix: r.phoenix,
  };
}

/**
 * Wraps a compute function with a per-directory in-memory cache (the files are committed and do not change
 * while the server runs). A failure is not cached; it returns 404 with the command that reproduces it.
 */
function cached<T extends { available: true }>(compute: (dir: string) => Promise<T>, command: string) {
  const cache = new Map<string, Promise<T>>();
  return async (
    dir: string,
  ): Promise<{ status: number; body: T | { available: false; reason: string; command: string } }> => {
    let p = cache.get(dir);
    if (!p) {
      p = compute(dir);
      cache.set(dir, p);
    }
    try {
      return { status: 200, body: await p };
    } catch (err) {
      cache.delete(dir);
      const code = (err as NodeJS.ErrnoException).code;
      // Fixed text only: a raw error message carries the absolute local path.
      const why = code === "ENOENT" ? "missing files" : "unreadable files";
      // never leak the absolute local path
      return {
        status: 404,
        body: { available: false, reason: `No World recordings in ${displayPath(dir)} (${why}).`, command },
      };
    }
  };
}

export const handleWorldCalibrationRequest = cached(
  computeWorldCalibration as (dir: string) => Promise<Extract<WorldCalibrationResponse, { available: true }>>,
  CALIBRATION_COMMAND,
);
export const handleWorldMmSimRequest = cached(
  computeWorldMmSim as (dir: string) => Promise<Extract<WorldMmSimResponse, { available: true }>>,
  MM_SIM_COMMAND,
);

/** One honest sentence on the Brier comparison; never claims a difference on a small or close sample. */
export function calibrationReading(r: {
  markets: number;
  minMarkets: number;
  all: { brierModel: number | null; brierWorld: number | null };
}): string {
  const { brierModel: m, brierWorld: w } = r.all;
  if (m === null || w === null) return "Not enough scored rows to compare.";
  if (r.markets < r.minMarkets) return `Small sample (${r.markets} markets), no claim.`;
  // Rows within a market are correlated, so the market count is the sample; a gap under 0.01 is not claimed.
  if (Math.abs(m - w) < 0.01) {
    return `Level with World, not better; a gap under 0.01 on ${r.markets} markets is not claimed as a difference.`;
  }
  return m < w
    ? `Model scores better than World's mid on ${r.markets} markets; not yet tested for significance.`
    : `World's mid scores better than the model on ${r.markets} markets.`;
}

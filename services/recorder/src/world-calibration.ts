// World calibration: is World's price (and our model) calibrated against real outcomes? (spec 015)
// Fetch (the only network use, public read-only Phoenix market data, never PayBox or World):
//   pnpm --filter @edge-desk/recorder world-calibration --fetch-phoenix [--in <dir>]
// Report (offline, reproducible from the saved files):
//   pnpm --filter @edge-desk/recorder world-calibration --in services/recorder/fixtures/world-history
//        [--ledger <path>] (default <repo>/data/world-calibration.jsonl) [--no-write] [--json] [--basis <usd>]
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  type Candle1m,
  type ClvStats,
  type SubsetScore,
  scoreWorldCalibration,
  type WorldCalibrationEvent,
  type WorldCalibrationReport,
} from "@edge-desk/core";
import { createPhoenixReader } from "@edge-desk/venue-phoenix";
import { DATA_DIR, displayPath } from "./paths.js";
import { openLedgerWriter } from "./store.js";
import {
  buildRows,
  loadMarkets,
  loadPhoenix,
  neededSpanMs,
  PHOENIX_FILE,
  type PhoenixFile,
} from "./world-calibration-lib.js";

const MIN_MS = 60_000;
const f = (n: number | null, d = 4): string => (n === null ? "-" : n.toFixed(d));

function clvLine(name: string, c: ClvStats): string {
  return `  ${name}: n=${c.n}, toward ${c.toward}, away ${c.away}, flat ${c.flat}, share toward ${f(c.shareToward, 3)}, mean move ${f(c.meanMove)}`;
}

function subsetText(name: string, s: SubsetScore): string[] {
  const lines = [
    `${name}: ${s.rows} rows, ${s.markets} markets`,
    `  Brier model ${f(s.brierModel)} | Brier World mid ${f(s.brierWorld)} | always-0.5 baseline 0.2500`,
    clvLine("CLV next row", s.clvNextRow),
    clvLine("CLV last row", s.clvLastRow),
    "  bucket      model n  mean p  hit  |  World n  mean p  hit",
  ];
  s.bucketsModel.forEach((b, i) => {
    const w = s.bucketsWorld[i] as (typeof s.bucketsWorld)[number];
    lines.push(
      `  ${f(b.lo, 1)}-${f(b.hi, 1)}  ${String(b.count).padStart(9)}  ${f(b.meanP, 3).padStart(6)}  ${f(b.realizedRate, 2).padStart(4)}  |  ${String(w.count).padStart(7)}  ${f(w.meanP, 3).padStart(6)}  ${f(w.realizedRate, 2).padStart(4)}`,
    );
  });
  return lines;
}

export function formatWorldCalibration(r: WorldCalibrationReport, phoenix: PhoenixFile, basis = 0): string {
  const cov = phoenix.coverage;
  return [
    `World calibration (backtest) - ${r.label}`,
    `Note: ${r.sampleNote}`,
    `Rows: ${r.rowsTotal} before close, ${r.rowsScored} scored, skipped ${r.rowsSkipped.missingQuote} without quotes and ${r.rowsSkipped.missingModel} without a full 120-candle Phoenix history`,
    `Phoenix: ${phoenix.symbol} 1m candles, ${cov.count} saved (${cov.firstMs ? new Date(cov.firstMs).toISOString() : "none"} to ${cov.lastMs ? new Date(cov.lastMs).toISOString() : "none"}), fetched ${phoenix.fetchedAt}`,
    `Model: fairYes with Phoenix spot vs World open price, realised vol of the 120 prior 1m candles, 60 s TWAP; Phoenix-to-Chainlink basis ${basis === 0 ? "not applied" : `${basis} USD applied to spot`}.`,
    "",
    ...subsetText("All rows", r.all),
    "",
    ...subsetText(`Non-wide rows (YES spread <= 0.20)`, r.nonWide),
  ].join("\n");
}

async function fetchPhoenix(dir: string): Promise<void> {
  const { fromMs, toMs } = neededSpanMs(await loadMarkets(dir));
  const reader = createPhoenixReader();
  const raw = await reader.getCandlesRange("BTC", "1m", fromMs, toMs);
  const byT = new Map<number, Candle1m>();
  for (const c of raw) if (c.isFinal) byT.set(c.t, { t: c.t, o: c.o, h: c.h, l: c.l, c: c.c, isFinal: true });
  const candles = [...byT.values()].sort((a, b) => a.t - b.t);
  const file: PhoenixFile = {
    source: "Phoenix public market data (getCandlesV2), read-only, no auth",
    fetchedAt: new Date().toISOString(),
    symbol: "BTC",
    interval: "1m",
    requestedFromMs: fromMs,
    requestedToMs: toMs,
    coverage: {
      count: candles.length,
      firstMs: candles[0]?.t ?? null,
      lastMs: candles[candles.length - 1]?.t ?? null,
    },
    candles,
  };
  const out = join(dir, PHOENIX_FILE);
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, `${JSON.stringify(file)}\n`);
  const expected = Math.floor((toMs - fromMs) / MIN_MS);
  console.log(
    `Saved ${candles.length} of ${expected} expected candles to ${displayPath(out)} (${file.coverage.firstMs ? new Date(file.coverage.firstMs).toISOString() : "none"} to ${file.coverage.lastMs ? new Date(file.coverage.lastMs).toISOString() : "none"}); requested ${new Date(fromMs).toISOString()} to ${new Date(toMs).toISOString()}`,
  );
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      in: { type: "string" },
      "fetch-phoenix": { type: "boolean", default: false },
      ledger: { type: "string", default: resolve(DATA_DIR, "world-calibration.jsonl") },
      "no-write": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      basis: { type: "string", default: "0" },
    },
  });
  if (!values.in) throw new Error("--in <dir with World history files> is required");
  const dir = resolve(values.in);
  if (values["fetch-phoenix"]) return fetchPhoenix(dir);

  const basis = Number(values.basis);
  if (!Number.isFinite(basis)) throw new Error("--basis must be a number (USD added to Phoenix spot)");
  const markets = await loadMarkets(dir);
  const phoenix = await loadPhoenix(join(dir, PHOENIX_FILE));
  const report = scoreWorldCalibration(buildRows(markets, phoenix.candles, basis));
  console.log(values.json ? JSON.stringify(report, null, 2) : formatWorldCalibration(report, phoenix, basis));

  if (!values["no-write"] && report.all.brierModel !== null && report.all.brierWorld !== null) {
    const event: WorldCalibrationEvent = {
      v: 1,
      type: "world-calibration",
      ts: new Date().toISOString(),
      source: "world",
      label: report.label,
      markets: report.markets,
      rowsScored: report.rowsScored,
      smallSample: report.smallSample,
      brierModel: report.all.brierModel,
      brierWorld: report.all.brierWorld,
      tickers: markets.map((m) => m.ticker).join(","),
      reportJson: JSON.stringify(report),
    };
    const writer = await openLedgerWriter(values.ledger as string);
    try {
      await writer.append(event);
    } finally {
      await writer.close();
    }
    console.error(`Ledger: ${displayPath(values.ledger as string)}`);
  }
}

if (process.argv[1] && /world-calibration\.(ts|js)$/.test(process.argv[1])) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

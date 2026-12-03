// Paper market maker on recorded World data (spec 017 T003). Offline and reproducible from the saved files;
// never calls World, PayBox or any trading tool, and contains no order placement (FR-002).
//   pnpm --filter @edge-desk/recorder world-mm-sim --in services/recorder/fixtures/world-history
//        [--ledger <path>] (default <repo>/data/world-mm-sim.jsonl) [--no-write] [--json] [--fills]
//        [--k <n>] [--size <n>] [--limit <n>]
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type QuoteParams, validateLedgerEvent, type WorldMmSimEvent } from "@edge-desk/core";
import { DATA_DIR, displayPath } from "./paths.js";
import { openLedgerWriter } from "./store.js";
import {
  loadMarkets,
  loadPhoenix,
  openBases,
  PHOENIX_FILE,
  type PhoenixFile,
} from "./world-calibration-lib.js";
import {
  DEFAULT_SIM_PARAMS,
  FILL_RULE_NOTES,
  type FillRule,
  prepareSimMarkets,
  type SimResult,
  SPREAD_MULTIPLIERS,
  simulate,
} from "./world-mm-sim-lib.js";

export const SIM_LABEL = "simulation, recorded World data";
const BASIS_METHOD = "open-minute (per market, known at open)";

export interface MmSimRun {
  spreadMultiplier: number;
  result: SimResult;
}

export interface MmSimReport {
  /** "simulation, recorded World data, N markets, <from> to <to>" */
  label: string;
  notes: string[];
  dataFrom: string;
  dataTo: string;
  recordedFrom: string;
  recordedTo: string;
  phoenix: { source: string; fetchedAt: string; candles: number };
  basisMethod: string;
  /** Markets without an open basis (no fair, never quoted). */
  marketsWithoutBasis: string[];
  baseParams: QuoteParams;
  fillRuleNotes: Record<FillRule, string>;
  runs: MmSimRun[];
}

const iso = (sec: number): string => new Date(sec * 1000).toISOString();

/** All runs (each spread multiplier × each fill rule) from the saved files. Pure given its inputs. */
export function buildMmSimReport(
  markets: Awaited<ReturnType<typeof loadMarkets>>,
  phoenix: PhoenixFile,
  baseParams: QuoteParams = DEFAULT_SIM_PARAMS,
): MmSimReport {
  if (markets.length === 0) throw new Error("no World market files found");
  const bases = openBases(markets, phoenix.candles);
  const sim = prepareSimMarkets(markets, phoenix.candles, bases);
  const ts = sim.flatMap((m) => m.rows.map((r) => r.ts));
  const reads = markets
    .map((m) => m.read_at)
    .filter((r): r is string => typeof r === "string")
    .sort();
  const dataFrom = iso(Math.min(...ts));
  const dataTo = iso(Math.max(...ts));
  const runs: MmSimRun[] = [];
  for (const mult of SPREAD_MULTIPLIERS) {
    const params = { ...baseParams, k: baseParams.k * mult };
    for (const rule of ["cross", "volume"] as const) {
      runs.push({ spreadMultiplier: mult, result: simulate(sim, rule, params) });
    }
  }
  return {
    label: `${SIM_LABEL}, ${markets.length} markets, ${dataFrom.slice(0, 10)} to ${dataTo.slice(0, 10)}`,
    notes: [
      "Simulation on recorded World top-of-book rows (5-minute resolution, ~$10 per side). No individual trades were recorded; only each market's total volume.",
      "Positions settle at the real outcome ($1 YES, 0 NO). World fees for an LP are unknown and not charged.",
      `${markets.length} markets over ~1.5 days: a small sample, no claim of profitability either way.`,
    ],
    dataFrom,
    dataTo,
    recordedFrom: reads[0] ?? "unknown",
    recordedTo: reads[reads.length - 1] ?? "unknown",
    phoenix: { source: phoenix.source, fetchedAt: phoenix.fetchedAt, candles: phoenix.coverage.count },
    basisMethod: BASIS_METHOD,
    marketsWithoutBasis: markets.filter((m) => !bases.has(m.ticker)).map((m) => m.ticker),
    baseParams,
    fillRuleNotes: FILL_RULE_NOTES,
    runs,
  };
}

const f = (n: number | null, d = 2): string => (n === null ? "-" : n.toFixed(d));
const pad = (s: string, n: number): string => s.padStart(n);

export function formatMmSim(r: MmSimReport, showFills = false): string {
  const p = r.baseParams;
  const lines = [
    `World paper market maker (${r.label})`,
    ...r.notes.map((n) => `Note: ${n}`),
    `Data: rows ${r.dataFrom} to ${r.dataTo}; recorded ${r.recordedFrom} to ${r.recordedTo}; Phoenix ${r.phoenix.candles} 1m candles fetched ${r.phoenix.fetchedAt}`,
    `Fair: fairYes, Phoenix spot minus ${r.basisMethod} basis, realised vol of 120 prior 1m candles.${r.marketsWithoutBasis.length ? ` No basis (not quoted): ${r.marketsWithoutBasis.join(", ")}` : ""}`,
    `Quotes: half-spread = ${p.floorHalfSpread} + k x phi(PhiInv(fair)) x sqrt(min(dt, T_eff)/T_eff), dt ${p.quoteIntervalSec} s; size ${p.size}/side, inventory limit ${p.inventoryLimit}, skew ${p.skewFactor} x half-spread at the limit; no quotes inside the TWAP window.`,
    ...(["cross", "volume"] as const).map((rule) => `Fill rule "${rule}": ${r.fillRuleNotes[rule]}`),
    "",
    "     k  rule    PnL $   fills  contracts  our spread  World spread  markout $  per ctr  max inv  capital $",
  ];
  for (const run of r.runs) {
    const t = run.result.totals;
    lines.push(
      `${pad(f(run.result.params.k), 6)}  ${run.result.fillRule.padEnd(6)} ${pad(f(t.pnlUsd), 7)}  ${pad(String(t.fills), 6)}  ${pad(String(t.contracts), 9)}  ${pad(f(t.avgSpreadOurs, 3), 10)}  ${pad(f(t.avgSpreadWorld, 3), 12)}  ${pad(f(t.markoutUsd), 9)}  ${pad(f(t.markoutPerContract, 3), 7)}  ${pad(String(t.maxInventory), 7)}  ${pad(f(t.capitalUsd), 9)}`,
    );
  }
  for (const run of r.runs.filter((x) => x.spreadMultiplier === 1)) {
    lines.push(
      "",
      `Per market, k ${f(run.result.params.k)}, ${run.result.fillRuleLabel}:`,
      "  ticker                    out  vol $   PnL $  fills  ctr  max inv  markout $  ours   World  capital $",
    );
    for (const m of run.result.markets) {
      lines.push(
        `  ${m.ticker.padEnd(25)} ${m.outcome.padEnd(3)} ${pad(f(m.volumeUsd, 0), 5)} ${pad(f(m.pnlUsd), 7)}  ${pad(String(m.fills), 5)}  ${pad(String(m.contracts), 3)}  ${pad(String(m.maxInventory), 7)}  ${pad(f(m.markoutUsd), 9)}  ${f(m.avgSpreadOurs, 3)}  ${f(m.avgSpreadWorld, 3)}  ${pad(f(m.capitalUsd), 9)}`,
      );
      if (showFills) {
        for (const x of m.fillList) {
          lines.push(
            `      ${x.side} ${x.contracts} @ ${x.price.toFixed(4)} quoted ${iso(x.quotedAt)}, triggered by row ${x.ticker} ts ${x.ts}; fair ${x.fairAtQuote.toFixed(4)} -> ${f(x.fairNext, 4)}; inv ${x.inventoryAfter}`,
          );
        }
      }
    }
  }
  return lines.join("\n");
}

/** One validated ledger event per run. */
export function mmSimEvents(r: MmSimReport, nowIso: string): WorldMmSimEvent[] {
  return r.runs.map((run) => {
    const t = run.result.totals;
    const event: WorldMmSimEvent = {
      v: 1,
      type: "world-mm-sim",
      ts: nowIso,
      source: "world",
      label: r.label,
      fillRule: run.result.fillRule,
      fillRuleLabel: run.result.fillRuleLabel,
      paramsJson: JSON.stringify({
        ...run.result.params,
        spreadMultiplier: run.spreadMultiplier,
        basisMethod: r.basisMethod,
      }),
      markets: t.markets,
      dataFrom: r.dataFrom,
      dataTo: r.dataTo,
      recordedFrom: r.recordedFrom,
      recordedTo: r.recordedTo,
      pnlUsd: t.pnlUsd,
      fills: t.fills,
      contracts: t.contracts,
      maxInventory: t.maxInventory,
      markoutUsd: t.markoutUsd,
      avgSpreadOurs: t.avgSpreadOurs,
      avgSpreadWorld: t.avgSpreadWorld,
      capitalUsd: t.capitalUsd,
      tickers: run.result.markets.map((m) => m.ticker).join(","),
      reportJson: JSON.stringify({
        ...r,
        runs: undefined,
        run,
        fillRuleNote: r.fillRuleNotes[run.result.fillRule],
      }),
    };
    const checked = validateLedgerEvent(event);
    if (typeof checked === "string") throw new Error(`world-mm-sim event invalid: ${checked}`);
    return event;
  });
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      in: { type: "string" },
      ledger: { type: "string", default: resolve(DATA_DIR, "world-mm-sim.jsonl") },
      "no-write": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      fills: { type: "boolean", default: false },
      k: { type: "string" },
      size: { type: "string" },
      limit: { type: "string" },
    },
  });
  if (!values.in) throw new Error("--in <dir with World history files> is required");
  const dir = resolve(values.in);
  const num = (v: string | undefined, name: string, dflt: number): number => {
    if (v === undefined) return dflt;
    const n = Number(v);
    if (!(Number.isFinite(n) && n > 0)) throw new Error(`--${name} must be a positive number`);
    return n;
  };
  const params: QuoteParams = {
    ...DEFAULT_SIM_PARAMS,
    k: num(values.k, "k", DEFAULT_SIM_PARAMS.k),
    size: num(values.size, "size", DEFAULT_SIM_PARAMS.size),
    inventoryLimit: num(values.limit, "limit", DEFAULT_SIM_PARAMS.inventoryLimit),
  };
  const report = buildMmSimReport(await loadMarkets(dir), await loadPhoenix(join(dir, PHOENIX_FILE)), params);
  console.log(values.json ? JSON.stringify(report, null, 2) : formatMmSim(report, values.fills));

  if (!values["no-write"]) {
    const events = mmSimEvents(report, new Date().toISOString());
    const writer = await openLedgerWriter(values.ledger as string);
    try {
      for (const e of events) await writer.append(e);
    } finally {
      await writer.close();
    }
    console.error(`Ledger: ${events.length} world-mm-sim events -> ${displayPath(values.ledger as string)}`);
  }
}

if (process.argv[1] && /world-mm-sim\.(ts|js)$/.test(process.argv[1])) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

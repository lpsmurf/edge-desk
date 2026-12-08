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
  CAPTURE_SHARES,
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
  /** Min / max read_at of the files; null when the files do not say. */
  recordedFrom: string | null;
  recordedTo: string | null;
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
    runs.push({ spreadMultiplier: mult, result: simulate(sim, "cross", params) });
    for (const share of CAPTURE_SHARES) {
      runs.push({ spreadMultiplier: mult, result: simulate(sim, "volume", params, share) });
    }
  }
  return {
    label: `${SIM_LABEL}, ${markets.length} markets, ${dataFrom.slice(0, 10)} to ${dataTo.slice(0, 10)}`,
    notes: [
      "Simulation on recorded World top-of-book rows (5-minute resolution, ~$10 per side). No individual trades were recorded; only each market's total volume.",
      "Positions settle at the real outcome ($1 YES, 0 NO). World fees for an LP are unknown and not charged.",
      `${markets.length} markets over ~${Math.max(1, Math.round((Date.parse(dataTo) - Date.parse(dataFrom)) / 86_400_000))} days; quotes are simulated, not traded, so no claim of profitability either way.`,
      "Read results as a range: the cross rule is the conservative low end; volume-share runs are assumptions (100% capture is an upper bound) and are not a headline.",
    ],
    dataFrom,
    dataTo,
    recordedFrom:
      reads.length > 0 && Number.isFinite(Date.parse(reads[0] as string)) ? (reads[0] as string) : null,
    recordedTo:
      reads.length > 0 && Number.isFinite(Date.parse(reads[reads.length - 1] as string))
        ? (reads[reads.length - 1] as string)
        : null,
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

const shortRule = (res: SimResult): string =>
  res.captureShare === null
    ? "cross"
    : `vol ${Math.round(res.captureShare * 100)}%${res.captureShare >= 1 ? " UB" : ""}`;

export function formatMmSim(r: MmSimReport, showFills = false): string {
  const p = r.baseParams;
  const lines = [
    `World paper market maker (${r.label})`,
    ...r.notes.map((n) => `Note: ${n}`),
    `Data: rows ${r.dataFrom} to ${r.dataTo}; recorded ${r.recordedFrom ?? "unknown"} to ${r.recordedTo ?? "unknown"}; Phoenix ${r.phoenix.candles} 1m candles fetched ${r.phoenix.fetchedAt}`,
    `Fair: fairYes, Phoenix spot minus ${r.basisMethod} basis, realised vol of 120 prior 1m candles.${r.marketsWithoutBasis.length ? ` No basis (not quoted): ${r.marketsWithoutBasis.join(", ")}` : ""}`,
    `Quotes: half-spread = ${p.floorHalfSpread} + k x phi(PhiInv(fair)) x sqrt(min(dt, T_eff)/T_eff), dt ${p.quoteIntervalSec} s; size ${p.size}/side, inventory limit ${p.inventoryLimit}, skew ${p.skewFactor} x half-spread at the limit; no quotes inside the TWAP window.`,
    ...(["cross", "volume"] as const).map((rule) => `Fill rule "${rule}": ${r.fillRuleNotes[rule]}`),
    "",
    "PnL range (cross = conservative low end; volume shares are assumptions, 100% is an upper bound):",
  ];
  for (const mult of [...new Set(r.runs.map((x) => x.spreadMultiplier))]) {
    const rs = r.runs.filter((x) => x.spreadMultiplier === mult).map((x) => x.result);
    lines.push(
      `  k ${f(rs[0]?.params.k ?? null)}: ${rs.map((x) => `${shortRule(x)} ${f(x.totals.pnlUsd)}`).join(" | ")}`,
    );
  }
  lines.push(
    "",
    "PnL = spread capture (vs fair when quoted) + inventory/settlement. Peak loss = worst settlement loss of the filled position carried; resting = quotes.ts capital (inventory at fair + one full fill per side). Max over markets.",
    "     k  rule         PnL $  spread $   inv $  fills  contracts  ours   World  markout $  per ctr  max inv  end inv  peak loss $  resting $  skip win/gap",
  );
  for (const run of r.runs) {
    const t = run.result.totals;
    lines.push(
      `${pad(f(run.result.params.k), 6)}  ${shortRule(run.result).padEnd(10)} ${pad(f(t.pnlUsd), 7)}  ${pad(f(t.spreadCaptureUsd), 8)}  ${pad(f(t.inventoryPnlUsd), 7)}  ${pad(String(t.fills), 5)}  ${pad(String(t.contracts), 9)}  ${f(t.avgSpreadOurs, 3)}  ${f(t.avgSpreadWorld, 3)}  ${pad(f(t.markoutUsd), 9)}  ${pad(f(t.markoutPerContract, 3), 7)}  ${pad(String(t.maxInventory), 7)}  ${pad(String(t.endInventorySum), 7)}  ${pad(f(t.peakSettlementLossUsd), 11)}  ${pad(f(t.restingCollateralUsd), 9)}  ${t.skippedInWindow}/${t.skippedGap}`,
    );
  }
  for (const run of r.runs.filter(
    (x) => x.spreadMultiplier === 1 && (x.result.captureShare === null || x.result.captureShare === 0.25),
  )) {
    lines.push(
      "",
      `Per market, k ${f(run.result.params.k)}, ${run.result.fillRuleLabel}:`,
      "  ticker                    out  vol $   PnL $  fills  ctr  max inv  end inv  markout $  ours   World  peak loss $",
    );
    for (const m of run.result.markets) {
      lines.push(
        `  ${m.ticker.padEnd(25)} ${m.outcome.padEnd(3)} ${pad(f(m.volumeUsd, 0), 5)} ${pad(f(m.pnlUsd), 7)}  ${pad(String(m.fills), 5)}  ${pad(String(m.contracts), 3)}  ${pad(String(m.maxInventory), 7)}  ${pad(String(m.endInventory), 7)}  ${pad(f(m.markoutUsd), 9)}  ${f(m.avgSpreadOurs, 3)}  ${f(m.avgSpreadWorld, 3)}  ${pad(f(m.peakSettlementLossUsd), 11)}`,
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
        captureShare: run.result.captureShare,
        basisMethod: r.basisMethod,
      }),
      markets: t.markets,
      dataFrom: r.dataFrom,
      dataTo: r.dataTo,
      recordedFrom: r.recordedFrom,
      recordedTo: r.recordedTo,
      captureShare: run.result.captureShare,
      pnlUsd: t.pnlUsd,
      spreadCaptureUsd: t.spreadCaptureUsd,
      inventoryPnlUsd: t.inventoryPnlUsd,
      endInventorySum: t.endInventorySum,
      fills: t.fills,
      contracts: t.contracts,
      maxInventory: t.maxInventory,
      markoutUsd: t.markoutUsd,
      avgSpreadOurs: t.avgSpreadOurs,
      avgSpreadWorld: t.avgSpreadWorld,
      peakSettlementLossUsd: t.peakSettlementLossUsd,
      restingCollateralUsd: t.restingCollateralUsd,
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
  // Validate the ledger events before printing anything, so a bad report never looks like a result.
  const events = mmSimEvents(report, new Date().toISOString());
  console.log(values.json ? JSON.stringify(report, null, 2) : formatMmSim(report, values.fills));

  if (!values["no-write"]) {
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

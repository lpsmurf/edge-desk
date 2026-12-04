// Ledger report: everything printed is computed from ledger events only (spec 002 FR-007).
// Run: pnpm --filter @edge-desk/recorder report [--ledger <path>] (default <repo>/data/ledger.jsonl)
// Read-only: never writes or locks the ledger.
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { type LedgerSummary, parseLedger, summarizeLedger } from "@edge-desk/core";
import { paperLedgerPath } from "./paths.js";
import { readLedgerText } from "./store.js";

const f = (n: number | null, d = 4): string => (n === null ? "-" : n.toFixed(d));
const pct = (n: number | null): string => (n === null ? "-" : `${(n * 100).toFixed(1)}%`);

export function formatReport(s: LedgerSummary, skipped: number, path: string): string {
  const out: string[] = [];
  out.push(`Ledger report: ${path}`);
  out.push(
    skipped > 0 ? `Skipped ${skipped} unreadable ledger line(s); file untouched.` : "No unreadable lines.",
  );
  out.push("");
  const c = s.calibration;
  out.push(`Calibration (${c.n} backtest points)`);
  if (c.n === 0) {
    out.push("  none");
  } else {
    out.push(`  brier ${f(c.brier)} (baseline ${f(c.baseline, 2)}), log-loss ${f(c.logLoss)}`);
    out.push("  bucket        n   mean p   realized up-rate");
    for (const r of c.table) {
      out.push(
        `  ${f(r.lo, 1)}-${f(r.hi, 1)}  ${String(r.count).padStart(6)}   ${r.meanP === null ? "     -" : f(r.meanP)}   ${f(r.realizedRate)}`,
      );
    }
  }
  out.push("");
  const e = s.entries;
  out.push("Paper entries");
  out.push(`  opened ${e.opened}: open ${e.open}, resolved ${e.resolved}, void ${e.void}`);
  out.push(`  hit rate ${pct(e.hitRate)} (${e.wins}/${e.resolved} resolved, void excluded)`);
  out.push(`  net PnL (after fees) total ${f(e.totalPnl, 2)}, mean per resolved entry ${f(e.meanPnl, 2)}`);
  out.push(`  mean CLV ${f(e.meanClv)} price points (${e.clvCount} entries with CLV)`);
  out.push("");
  const b = s.basis;
  out.push(`Basis: Phoenix mark minus World open (${b.n} observations)`);
  if (b.n === 0) {
    out.push("  none");
  } else {
    out.push(
      `  mean ${f(b.meanDiff, 2)} USD, mean |diff| ${f(b.meanAbsDiff, 2)}, max |diff| ${f(b.maxAbsDiff, 2)}`,
    );
    for (const a of b.byAsset) out.push(`  ${a.asset}: n ${a.n}, mean ${f(a.meanDiff, 2)}`);
  }
  return out.join("\n");
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { ledger: { type: "string", default: paperLedgerPath() } } });
  const path = values.ledger as string;
  const text = await readLedgerText(path);
  if (text === "") {
    console.error(`No ledger at ${path} (missing or empty).`);
    process.exitCode = 1;
    return;
  }
  const { events, skipped } = parseLedger(text);
  console.log(formatReport(summarizeLedger(events), skipped.length, path));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

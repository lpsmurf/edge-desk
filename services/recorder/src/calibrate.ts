// Calibration backtest: fair-value model vs. what Phoenix prices did, per asset x window x offset.
// Run: pnpm --filter @edge-desk/recorder calibrate [--assets BTC,ETH,SOL] [--days 7] [--windows 15,60]
//        [--ledger <path>] (default <repo>/data/calibration.jsonl) [--no-write]
// Read-only against Phoenix; writes calibration-point events to a local ledger unless --no-write.
import { parseArgs } from "node:util";
import {
  BRIER_BASELINE,
  brier,
  type CalibrationPointEvent,
  type Candle1m,
  calibrationTable,
  enumerateWindows,
  evaluateWindow,
  evaluationOffsets,
  logLoss,
  type WindowSkipReason,
} from "@edge-desk/core";
import { createPhoenixReader } from "@edge-desk/venue-phoenix";
import { calibrationLedgerPath } from "./paths.js";
import { openLedgerWriter } from "./store.js";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Extra history before the range so the first windows have their 120-candle vol lookback. */
const BUFFER_MS = 3 * 60 * MINUTE_MS;

function intList(raw: string, flag: string): number[] {
  const out = raw.split(",").map((x) => Number(x.trim()));
  if (out.length === 0 || out.some((n) => !Number.isInteger(n) || n <= 0)) {
    throw new Error(`--${flag} must be a comma-separated list of positive integers`);
  }
  return out;
}

const f = (n: number, d = 4): string => n.toFixed(d);

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      assets: { type: "string", default: "BTC,ETH,SOL" },
      days: { type: "string", default: "7" },
      windows: { type: "string", default: "15,60" },
      ledger: { type: "string", default: calibrationLedgerPath() },
      "no-write": { type: "boolean", default: false },
    },
  });
  const assets = [
    ...new Set(
      (values.assets as string)
        .split(",")
        .map((a) => a.trim().toUpperCase())
        .filter(Boolean),
    ),
  ];
  const days = Number(values.days);
  if (assets.length === 0) throw new Error("--assets is empty");
  if (!Number.isFinite(days) || days <= 0) throw new Error("--days must be a positive number");
  const lengths = [...new Set(intList(values.windows as string, "windows"))];
  for (const l of lengths) evaluationOffsets(l); // throws for unsupported lengths

  const nowMs = Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;
  const fromMs = nowMs - days * DAY_MS;
  const phoenix = createPhoenixReader();

  const writer = values["no-write"] ? undefined : await openLedgerWriter(values.ledger as string);
  try {
    type Pt = CalibrationPointEvent;
    const points: Pt[] = [];
    const skipped = new Map<WindowSkipReason, number>();
    let usedFrom = Number.POSITIVE_INFINITY;
    let usedTo = Number.NEGATIVE_INFINITY;

    for (const asset of assets) {
      const raw = await phoenix.getCandlesRange(asset, "1m", fromMs - BUFFER_MS, nowMs);
      // Minute-indexed map de-duplicates pages; then back to a sorted array for evaluateWindow.
      const byMinute = new Map<number, Candle1m>();
      for (const c of raw) byMinute.set(c.t, c);
      const candles = [...byMinute.values()].sort((a, b) => a.t - b.t);
      console.error(`${asset}: ${candles.length} candles`);

      for (const lengthMin of lengths) {
        const windows = enumerateWindows(fromMs, nowMs, lengthMin);
        for (const w of windows) {
          for (const minutesBeforeClose of evaluationOffsets(lengthMin)) {
            const r = evaluateWindow({ candles, windowStartMs: w.startMs, lengthMin, minutesBeforeClose });
            if ("skipped" in r) {
              skipped.set(r.skipped, (skipped.get(r.skipped) ?? 0) + 1);
              continue;
            }
            usedFrom = Math.min(usedFrom, w.startMs);
            usedTo = Math.max(usedTo, w.closeMs);
            points.push({
              v: 1,
              type: "calibration-point",
              ts: new Date().toISOString(),
              source: "phoenix",
              id: `${asset}:${lengthMin}:${w.startMs}:${w.closeMs - minutesBeforeClose * MINUTE_MS}`,
              asset,
              lengthMin,
              windowStart: new Date(w.startMs).toISOString(),
              windowClose: new Date(w.closeMs).toISOString(),
              evaluatedAt: new Date(w.closeMs - minutesBeforeClose * MINUTE_MS).toISOString(),
              pYes: r.pYes,
              S: r.S,
              K: r.K,
              sigma: r.sigma,
              tauSec: r.tauSec,
              outcomeUp: r.outcomeUp,
            });
          }
        }
      }
    }

    if (writer) for (const p of points) await writer.append(p);

    console.log(
      `Calibration backtest: ${assets.join(",")} | ${days} d | windows ${lengths.join(",")} min | ${points.length} points`,
    );
    console.log(writer ? `Ledger: ${values.ledger}` : "Ledger: not written (--no-write)");
    console.log("");
    console.log("asset  len  offset      n    brier  baseline  log-loss");
    for (const asset of assets) {
      for (const lengthMin of lengths) {
        for (const off of evaluationOffsets(lengthMin)) {
          const sel = points.filter(
            (p) => p.asset === asset && p.lengthMin === lengthMin && p.tauSec === off * 60,
          );
          if (sel.length === 0) {
            console.log(
              `${asset.padEnd(5)}  ${String(lengthMin).padStart(3)}  ${String(off).padStart(6)}      0        -         -         -`,
            );
            continue;
          }
          console.log(
            `${asset.padEnd(5)}  ${String(lengthMin).padStart(3)}  ${String(off).padStart(6)}  ${String(sel.length).padStart(5)}  ${f(brier(sel))}    ${f(BRIER_BASELINE, 2)}    ${f(logLoss(sel))}`,
          );
        }
      }
    }

    console.log("");
    if (points.length > 0) {
      console.log(
        `Pooled: brier ${f(brier(points))} (baseline ${f(BRIER_BASELINE, 2)}), log-loss ${f(logLoss(points))}`,
      );
      console.log("Pooled calibration (all assets, windows and offsets)");
      console.log("bucket        n   mean p   realized up-rate");
      for (const row of calibrationTable(points)) {
        console.log(
          `${f(row.lo, 1)}-${f(row.hi, 1)}  ${String(row.count).padStart(6)}   ${row.meanP === null ? "     -" : f(row.meanP)}   ${row.realizedRate === null ? "-" : f(row.realizedRate)}`,
        );
      }
    } else {
      console.log("No points produced.");
    }

    console.log("");
    const skipText = [...skipped].map(([k, v]) => `${k}: ${v}`).join(", ");
    console.log(`Skipped: ${skipText || "none"}`);
    console.log(
      points.length > 0
        ? `Data range used: ${new Date(usedFrom).toISOString()} to ${new Date(usedTo).toISOString()} (requested ${new Date(fromMs).toISOString()} to ${new Date(nowMs).toISOString()})`
        : "Data range used: none",
    );
    console.log(
      "Note: settlement approximated by 1-minute OHLC averages of Phoenix prices, not Chainlink TWAP.",
    );
  } finally {
    await writer?.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

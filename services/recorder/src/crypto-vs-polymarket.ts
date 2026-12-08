// CLI: World vs Polymarket on the same crypto Up/Down windows (BTC/ETH/SOL/XRP, 1h or 15m).
// Network, read-only: World REST (Keychain key -> WORLD_API_KEY) and Polymarket's public Gamma/CLOB.
// Polymarket prices are read live and never written: only the aggregate report is saved (data/, gitignored).
// Run: WORLD_API_KEY="$(security find-generic-password -s edge-desk-world-api-key -w)" \
//        pnpm --filter @edge-desk/recorder crypto-vs-polymarket [--interval 1h|15m] [--days 14] [--assets btc,eth,sol,xrp]
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createPolymarketClient } from "@edge-desk/venue-polymarket";
import { createWorldClient } from "@edge-desk/venue-world";
import { buildReport, type CryptoReport, type PairedMarket } from "./crypto-vs-polymarket-lib.js";
import { DATA_DIR, displayPath } from "./paths.js";

const SERIES = { "1h": "60M", "15m": "15M" } as const;
const SETTINGS = {
  "1h": { lenS: 3600, worldRes: 300, pmFidelity: 1, maxLagS: 60 },
  "15m": { lenS: 900, worldRes: 60, pmFidelity: 1, maxLagS: 60 },
} as const;

const pct = (x: number | null) => (x === null ? "-" : `${(100 * x).toFixed(1)}%`);
const f = (x: number | null, d = 4) => (x === null ? "-" : x.toFixed(d));

export function formatReport(r: CryptoReport): string {
  const lines = [
    `World vs Polymarket, crypto Up/Down ${r.interval}, last ${r.days} days (${r.generatedAt})`,
    r.note,
    "",
  ];
  const block = (name: string, s: CryptoReport["overall"]) => {
    lines.push(
      `${name}: ${s.markets} markets, ${s.rows} paired rows, Polymarket volume $${Math.round(s.pmVolumeUsd).toLocaleString("en-US")}`,
      `  Brier World mid ${f(s.brierWorld)} | Polymarket ${f(s.brierPolymarket)} | mean |gap| ${f(s.meanAbsGap, 3)} | Polymarket outside World's quote ${pct(s.outsideWorldQuote)} | settled differently ${s.settlementMismatches}`,
    );
    for (const e of s.follow) {
      lines.push(
        `  follow Polymarket, gap >= ${e.threshold.toFixed(2)}: ${e.trades} trades, won ${e.wins}, PnL $${e.pnlPerContract.toFixed(2)} per contract-trade set, mean ${f(e.meanPnl, 3)} ± ${f(e.stdErr, 3)}, avg entry ${f(e.avgEntry, 3)}`,
      );
    }
  };
  block("All assets", r.overall);
  for (const [a, s] of Object.entries(r.byAsset)) block(a.toUpperCase(), s);
  lines.push(
    "",
    `Missing: ${r.missing.noPolymarket} without a Polymarket market, ${r.missing.noWorldRows} without World rows, ${r.missing.noPairs} with no aligned rows, ${r.missing.fetchErrors} failed to fetch twice.`,
  );
  return lines.join("\n");
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      interval: { type: "string", default: "1h" },
      days: { type: "string", default: "14" },
      assets: { type: "string", default: "btc,eth,sol,xrp" },
    },
  });
  const interval = values.interval as "1h" | "15m";
  if (!(interval in SETTINGS)) throw new Error("--interval must be 1h or 15m");
  const days = Number(values.days);
  if (!(days > 0 && days <= 30)) throw new Error("--days must be between 1 and 30");
  const assets = String(values.assets)
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .filter((a) => /^[a-z]{2,10}$/.test(a));
  const cfg = SETTINGS[interval];
  const world = createWorldClient();
  const pm = createPolymarketClient();
  const nowS = Math.floor(Date.now() / 1000);
  const fromS = nowS - days * 86_400;
  const markets: PairedMarket[] = [];
  const missing = { noPolymarket: 0, noWorldRows: 0, fetchErrors: 0 };

  for (const asset of assets) {
    const series = `WX${asset.toUpperCase()}${SERIES[interval]}`;
    const events = await world.listFinalizedEvents(series);
    const list = events
      .flatMap((e) => e.markets ?? [])
      .filter(
        (m) =>
          m.closeTime >= fromS &&
          m.closeTime <= nowS &&
          m.closeTime - m.openTime === cfg.lenS &&
          (m.result === "yes" || m.result === "no"),
      )
      .sort((a, b) => a.openTime - b.openTime);
    console.error(`${series}: ${list.length} settled markets in window`);
    let n = 0;
    for (const m of list) {
      const fetchBoth = () =>
        Promise.all([
          world.getPriceHistory(m.ticker, {
            startTs: m.openTime,
            endTs: m.closeTime,
            resolutionS: cfg.worldRes,
          }),
          pm.upDownEvent(asset, interval, m.openTime),
        ]);
      // One retry; a market that still fails is counted as missing, not fatal.
      const both = await fetchBoth().catch(() => fetchBoth().catch(() => null));
      if (!both) {
        missing.fetchErrors++;
        continue;
      }
      const [wh, ev] = both;
      if (!ev.data) {
        missing.noPolymarket++;
        continue;
      }
      if (wh.yes.length === 0) {
        missing.noWorldRows++;
        continue;
      }
      const range = { startTs: m.openTime, endTs: m.closeTime, fidelityMin: cfg.pmFidelity };
      const upToken = ev.data.upToken;
      const hist = await pm
        .pricesHistory(upToken, range)
        .catch(() => pm.pricesHistory(upToken, range).catch(() => null));
      if (!hist) {
        missing.fetchErrors++;
        continue;
      }
      markets.push({
        asset,
        ticker: m.ticker,
        openTs: m.openTime,
        closeTs: m.closeTime,
        yesWon: m.result === "yes",
        pmUpWon: ev.data.upWon,
        pmVolumeUsd: ev.data.volumeUsd,
        worldYes: wh.yes,
        worldNo: wh.no,
        pm: hist.data,
      });
      if (++n % 100 === 0) console.error(`  ${asset}: ${n} paired`);
    }
  }

  const report = buildReport(
    markets,
    { interval, days, maxLagS: cfg.maxLagS, nowIso: new Date().toISOString() },
    missing,
  );
  const out = join(DATA_DIR, `crypto-vs-polymarket-${interval}.json`);
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(formatReport(report));
  console.log(`\nSaved aggregates only to ${displayPath(out)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}

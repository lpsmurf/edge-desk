// CLI: backfill settled World hourly BTC Up/Down markets into the committed history (spec 015 T001).
// Read-only World REST calls with the user's API key (Keychain -> WORLD_API_KEY); nothing is traded.
// Run: WORLD_API_KEY="$(security find-generic-password -s edge-desk-world-api-key -w)" \
//        pnpm --filter @edge-desk/recorder world-backfill [--days 30] [--out <dir>]
// Writes one file per market in the same shape as the original copies; never overwrites an existing file.
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createWorldClient, type WorldClient, type WorldPriceHistory } from "@edge-desk/venue-world";
import { displayPath, worldHistoryDir } from "./paths.js";

export const SERIES = "WXBTC60M";
const RESOLUTION_S = 300;
const HOUR_S = 3600;
const TICKER = /^WXBTC60M-\d{2}[A-Z]{3}\d{6}-60$/;

export interface BackfillFile {
  ticker: string;
  read_at: string;
  source: string;
  request: { start_ts: number; end_ts: number; resolution: number };
  market: Record<string, unknown>;
  prices: WorldPriceHistory;
}

const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** Why a fetched market cannot be saved, or null if it passes the same checks as the original copies. */
export function checkMarketFile(f: BackfillFile): string | null {
  const m = f.market;
  if (m.ticker !== f.ticker) return "ticker mismatch";
  if (m.status !== "finalized") return `status ${String(m.status)}`;
  if (m.result !== "yes" && m.result !== "no") return `result ${String(m.result)}`;
  if (!num(m.openTime) || !num(m.closeTime) || m.closeTime - m.openTime !== HOUR_S)
    return "not a 60-minute window";
  const meta = m.metadata as { open_price?: unknown; close_price?: unknown } | undefined;
  if (!num(meta?.open_price) || !num(meta?.close_price)) return "missing open/close price";
  if ((meta.close_price >= meta.open_price ? "yes" : "no") !== m.result)
    return "result disagrees with prices";
  const { yes, no } = f.prices;
  if (!Array.isArray(yes) || !Array.isArray(no) || yes.length === 0) return "no price rows";
  for (const side of [yes, no]) {
    let last = -Infinity;
    for (const r of side) {
      if (!num(r.ts) || r.ts < m.openTime || r.ts > m.closeTime || r.ts < last)
        return "rows out of window or order";
      last = r.ts;
      if (r.bid !== null && r.ask !== null && !(0 <= r.bid && r.bid <= r.ask && r.ask <= 1))
        return "bad bid/ask";
    }
  }
  return null;
}

/** Settled hourly markets that closed in [fromS, toS], oldest first. */
export async function listSettled(client: WorldClient, fromS: number, toS: number): Promise<string[]> {
  const events = await client.listFinalizedEvents(SERIES);
  const out = new Set<string>();
  for (const e of events) {
    for (const m of e.markets ?? []) {
      const close = (m as { closeTime?: unknown }).closeTime;
      if (TICKER.test(m.ticker) && num(close) && close >= fromS && close <= toS) out.add(m.ticker);
    }
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

export async function backfill(
  client: WorldClient,
  opts: { dir: string; days: number; nowMs: number; log?: (s: string) => void },
): Promise<{ saved: number; skippedExisting: number; rejected: { ticker: string; reason: string }[] }> {
  const log = opts.log ?? console.log;
  const toS = Math.floor(opts.nowMs / 1000);
  const tickers = await listSettled(client, toS - opts.days * 86_400, toS);
  await mkdir(opts.dir, { recursive: true });
  const existing = new Set(await readdir(opts.dir));
  const rejected: { ticker: string; reason: string }[] = [];
  let saved = 0;
  let skippedExisting = 0;
  for (const ticker of tickers) {
    const name = `${ticker}.json`;
    if (existing.has(name)) {
      skippedExisting++;
      continue;
    }
    const market = await client.getMarket(ticker);
    const start = market.openTime as number;
    const end = market.closeTime as number;
    const prices = await client.getPriceHistory(ticker, {
      startTs: start,
      endTs: end,
      resolutionS: RESOLUTION_S,
    });
    const file: BackfillFile = {
      ticker,
      read_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      source: "World REST API (api.world.xyz), read-only",
      request: { start_ts: start, end_ts: end, resolution: RESOLUTION_S },
      market,
      prices,
    };
    const why = checkMarketFile(file);
    if (why) {
      rejected.push({ ticker, reason: why });
      continue;
    }
    await writeFile(join(opts.dir, name), `${JSON.stringify(file)}\n`, { flag: "wx" });
    saved++;
    if (saved % 50 === 0) log(`  saved ${saved}...`);
  }
  log(
    `${tickers.length} settled markets in the last ${opts.days} days: saved ${saved}, already present ${skippedExisting}, rejected ${rejected.length} (into ${displayPath(opts.dir)})`,
  );
  for (const r of rejected) log(`  rejected ${r.ticker}: ${r.reason}`);
  return { saved, skippedExisting, rejected };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: { days: { type: "string", default: "30" }, out: { type: "string" } },
  });
  const days = Number(values.days);
  if (!(days > 0 && days <= 90)) {
    console.error("--days must be between 1 and 90");
    process.exitCode = 1;
  } else {
    backfill(createWorldClient(), { dir: values.out ?? worldHistoryDir(), days, nowMs: Date.now() })
      .then((r) => {
        if (r.rejected.length > 0) process.exitCode = 2;
      })
      .catch((err) => {
        console.error(err instanceof Error ? err.message : err);
        process.exitCode = 1;
      });
  }
}

// Offline join for `world-calibration`: saved World quote histories + saved Phoenix 1m candles
// -> scored rows. No network, no clock: the same files always give the same report.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type Candle1m,
  fairYes,
  openBasisUsd,
  realizedVolAnnualized,
  WIDE_SPREAD,
  type WorldCalibrationRow,
} from "@edge-desk/core";

export const PHOENIX_FILE = "phoenix-btc-1m.json";
const MIN_MS = 60_000;
/** A candle counts as known at the quote time if it closed at most this long after it. */
const SPOT_TOLERANCE_MS = 1_000;
/** Realised-vol lookback, same as the scan (VOL_LOOKBACK in apps/mcp). */
export const VOL_LOOKBACK = 120;
/** World prices are in 1e-11 USD. */
const PRICE_SCALE = 1e-11;

interface Quote {
  bid: number | null;
  ask: number | null;
  ts: number;
}

export interface WorldMarketFile {
  ticker: string;
  /** ISO time the file was recorded. */
  read_at?: string;
  market: {
    result: string;
    /** Total traded volume, 1e-6 USDC. */
    volume?: number;
    tradesTotal?: number;
    openTime: number;
    closeTime: number;
    metadata: { open_price: number; close_price: number };
    rulesSecondary?: { tokens?: { window?: { value?: string } } };
  };
  prices: { yes: Quote[] };
}

export interface PhoenixFile {
  source: string;
  fetchedAt: string;
  symbol: string;
  interval: "1m";
  requestedFromMs: number;
  requestedToMs: number;
  coverage: { count: number; firstMs: number | null; lastMs: number | null };
  candles: Candle1m[];
}

export async function loadMarkets(dir: string): Promise<WorldMarketFile[]> {
  const names = (await readdir(dir)).filter((n) => n.startsWith("WXBTC") && n.endsWith(".json")).sort();
  const out: WorldMarketFile[] = [];
  for (const n of names) out.push(JSON.parse(await readFile(join(dir, n), "utf8")) as WorldMarketFile);
  return out;
}

export async function loadPhoenix(path: string): Promise<PhoenixFile> {
  return JSON.parse(await readFile(path, "utf8")) as PhoenixFile;
}

/** Time span (ms) that the fixtures need: 120 candles before the first open up to the last close. */
export function neededSpanMs(markets: WorldMarketFile[]): { fromMs: number; toMs: number } {
  const opens = markets.map((m) => m.market.openTime * 1000);
  const closes = markets.map((m) => m.market.closeTime * 1000);
  return { fromMs: Math.min(...opens) - (VOL_LOOKBACK + 5) * MIN_MS, toMs: Math.max(...closes) + MIN_MS };
}

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/**
 * Rows for every 5-minute quote of every market that lies before close. A row has a World mid
 * when yes bid and ask are present, and a model value when spot candle and the 120 prior candles
 * are all present and consecutive. `basisUsd` is Phoenix minus Chainlink: spot is adjusted by minus basis; a function gives a per-market value,
 * undefined = unknown, no model. Spot = close of the latest 1m candle that closed by the row time
 * (at most 1 s after it); the vol window is the 120 candles before that one.
 */
export function buildRows(
  markets: WorldMarketFile[],
  candles: Candle1m[],
  basisUsd: number | ((m: WorldMarketFile) => number | undefined) = 0,
): WorldCalibrationRow[] {
  const byT = candleIndex(candles);
  const rows: WorldCalibrationRow[] = [];
  for (const m of markets) {
    const closeSec = m.market.closeTime;
    const basis = typeof basisUsd === "number" ? basisUsd : basisUsd(m);
    if (m.market.result !== "yes" && m.market.result !== "no") {
      throw new Error(`${m.ticker}: unsupported result ${String(m.market.result)} (expected yes or no)`);
    }
    const outcomeUp = m.market.result === "yes";
    for (const q of m.prices.yes) {
      if (q.ts >= closeSec) continue;
      const hasQuote = finite(q.bid) && finite(q.ask);
      const mid = hasQuote ? ((q.bid as number) + (q.ask as number)) / 2 : null;
      const wide = hasQuote ? (q.ask as number) - (q.bid as number) > WIDE_SPREAD : false;
      const modelYes = modelAt(m, q.ts, byT, basis)?.pYes ?? null;
      rows.push({ ticker: m.ticker, ts: q.ts, worldMid: mid, modelYes, wide, outcomeUp });
    }
  }
  return rows;
}

/** Final 1m candles keyed by start time (ms). */
export function candleIndex(candles: Candle1m[]): Map<number, Candle1m> {
  const byT = new Map<number, Candle1m>();
  for (const c of candles) if (c.isFinal) byT.set(c.t, c);
  return byT;
}

/** Settlement TWAP window of a market, seconds (60 when the file does not say). */
export const twapSecOf = (m: WorldMarketFile): number =>
  Number(m.market.rulesSecondary?.tokens?.window?.value ?? 60);

/**
 * Model fair YES at `tsSec` for one market: spot = close of the 1m candle containing tsSec, realised vol of
 * the 120 prior consecutive candles, spot adjusted by minus `basis` (Phoenix minus Chainlink, USD).
 * Null when the candles have a gap or the basis is unknown.
 */
export function modelAt(
  m: WorldMarketFile,
  tsSec: number,
  byT: Map<number, Candle1m>,
  basis: number | undefined,
): { pYes: number; sigmaAnnual: number } | null {
  // Spot = latest 1m candle closed by the quote time (1 s tolerance: rows at :59 use the candle
  // closing at the next second; others use the previous minute). No look-ahead beyond 1 s.
  const minuteMs = Math.floor((tsSec * 1000 + SPOT_TOLERANCE_MS) / MIN_MS) * MIN_MS - MIN_MS;
  const spot = byT.get(minuteMs);
  if (!spot || basis === undefined) return null;
  const closes: number[] = [];
  for (let k = VOL_LOOKBACK; k >= 1; k--) {
    const c = byT.get(minuteMs - k * MIN_MS);
    if (!c) break;
    closes.push(c.c);
  }
  if (closes.length !== VOL_LOOKBACK) return null;
  const sigmaAnnual = realizedVolAnnualized(closes, 1);
  const pYes = fairYes({
    S: spot.c,
    K: m.market.metadata.open_price * PRICE_SCALE,
    tauSec: m.market.closeTime - tsSec,
    sigmaAnnual,
    twapSec: twapSecOf(m),
    basis: -basis,
  }).pYes;
  return { pYes, sigmaAnnual };
}

/** Per-market open basis: Phoenix close of the minute ending at openTime minus World open price (same candle as openRef in apps/mcp). */
export function openBases(markets: WorldMarketFile[], candles: Candle1m[]): Map<string, number> {
  const byT = candleIndex(candles);
  const out = new Map<string, number>();
  for (const m of markets) {
    const c = byT.get(m.market.openTime * 1000 - MIN_MS);
    if (c) out.set(m.ticker, openBasisUsd(c.c, m.market.metadata.open_price * PRICE_SCALE));
  }
  return out;
}

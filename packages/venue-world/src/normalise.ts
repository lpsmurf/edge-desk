import type { Market, MarketStatus, MarketVariant, Outcome, Quote } from "@edge-desk/core";
import type { WorldEvent, WorldMarket, WorldOrderbookResponse, WorldPriceSnapshot } from "./types.js";

/** Settlement mint whose `accounts` entry carries the YES/NO mints. */
export const CASH_MINT = "CASHx9KJUStyftLFWGvEVf59SGeG9sh5FfcnZMVPCASH";

/** Up/Down prices are u64 in 1e-11 USD (billionths of a cent). */
const UPDOWN_PRICE_SCALE = 1e11;

/** `WX{SYMBOL}{N}M`, e.g. WXBTC60M. Symbol length varies (BTC, HYPE). */
const UPDOWN_SERIES = /^WX([A-Z0-9]+?)(\d+)M$/;

export class WorldParseError extends Error {
  constructor(message: string) {
    super(`world: ${message}`);
    this.name = "WorldParseError";
  }
}

export function parseSeriesTicker(seriesTicker: string): {
  variant: MarketVariant;
  asset?: string;
  windowMinutes?: number;
} {
  const m = UPDOWN_SERIES.exec(seriesTicker);
  if (m?.[1] && m[2]) return { variant: "updown", asset: m[1], windowMinutes: Number(m[2]) };
  return { variant: "match" };
}

/** A market's Up/Down open price is present but unusable (not numeric or not > 0). */
export class WorldOpenPriceError extends WorldParseError {
  constructor(message: string) {
    super(message);
    this.name = "WorldOpenPriceError";
  }
}

/** Raw u64 (number or numeric string) in 1e-11 USD → USD. null/absent → null. Must be > 0. */
export function priceToUsd(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isFinite(n)) throw new WorldParseError("price is not numeric");
  if (n <= 0) throw new WorldParseError(`price must be > 0, got ${n}`);
  return n / UPDOWN_PRICE_SCALE;
}

function openPriceUsd(market: WorldMarket): number | null {
  try {
    return priceToUsd(market.metadata?.open_price);
  } catch (err) {
    const why = err instanceof Error ? err.message.replace(/^world: /, "") : String(err);
    throw new WorldOpenPriceError(`${market.ticker}: open_price ${why}`);
  }
}

export function mapStatus(status: string): MarketStatus {
  switch (status) {
    case "active":
    case "inactive": // display-only: active market without live quotes
      return "active";
    case "finalized":
      return "resolved";
    default:
      // "determined" (outcome known, dispute window) and "initialized" (not yet tradable)
      return "closed";
  }
}

function isoFromSeconds(sec: number, field: string): string {
  if (!Number.isFinite(sec)) throw new WorldParseError(`${field} is not a number`);
  return new Date(sec * 1000).toISOString();
}

/** One World binary market → core Market. Outcomes are always YES then NO. */
export function normaliseMarket(event: WorldEvent, market: WorldMarket): Market {
  const account = market.accounts?.[CASH_MINT];
  if (!account) throw new WorldParseError(`${market.ticker}: no accounts entry for CASH mint`);
  const series = parseSeriesTicker(event.seriesTicker);
  const outcomes: Outcome[] = [
    { name: "YES", mint: account.yesMint },
    { name: "NO", mint: account.noMint },
  ];
  const out: Market = {
    ticker: market.ticker,
    seriesTicker: event.seriesTicker,
    variant: series.variant,
    openTime: isoFromSeconds(market.openTime, "openTime"),
    closeTime: isoFromSeconds(market.closeTime, "closeTime"),
    openPriceUsd: series.variant === "updown" ? openPriceUsd(market) : null,
    outcomes,
    status: mapStatus(market.status),
  };
  if (series.asset !== undefined) out.asset = series.asset;
  if (series.windowMinutes !== undefined) out.windowMinutes = series.windowMinutes;
  return out;
}

/** All markets nested in an event. Empty when `withNestedMarkets` was not set. */
export function normaliseEvent(event: WorldEvent): Market[] {
  return (event.markets ?? []).map((m) => normaliseMarket(event, m));
}

export interface MarketIssue {
  ticker: string;
  asset?: string;
  error: string;
  /** true: the market was dropped; false: kept without an open price */
  skipped: boolean;
}

/** Markets of one series, with every parse problem reported (nothing is dropped silently). */
export interface MarketList {
  markets: Market[];
  /** Kept-but-degraded markets (bad open price) and dropped ones */
  issues: MarketIssue[];
  /** Number of markets dropped as unparseable */
  skipped: number;
  /** First drop reason, null when nothing was dropped */
  skipReason: string | null;
}

/** normaliseEventLenient over a list of events, with skip count and first skip reason. */
export function normaliseEventsLenient(events: WorldEvent[]): MarketList {
  const markets: Market[] = [];
  const issues: MarketIssue[] = [];
  for (const e of events) {
    const r = normaliseEventLenient(e);
    markets.push(...r.markets);
    issues.push(...r.issues);
  }
  const dropped = issues.filter((i) => i.skipped);
  return { markets, issues, skipped: dropped.length, skipReason: dropped[0]?.error ?? null };
}

/**
 * Like normaliseEvent, but one bad market never sinks the others: a bad open price keeps the market
 * with `openPriceUsd: null` (no fair value) and any other parse error drops it. Both are reported.
 */
export function normaliseEventLenient(event: WorldEvent): { markets: Market[]; issues: MarketIssue[] } {
  const markets: Market[] = [];
  const issues: MarketIssue[] = [];
  const asset = parseSeriesTicker(event.seriesTicker).asset;
  const entries: unknown[] = Array.isArray(event.markets) ? event.markets : [];
  for (const [index, entry] of entries.entries()) {
    // Garbage entries (null, numbers, objects without a ticker) count as skipped, never crash the event.
    if (!isMarketEntry(entry)) {
      issues.push({
        ticker: `${typeof event.ticker === "string" ? event.ticker : "event"}#${index}`,
        ...(asset ? { asset } : {}),
        error: `market entry ${index} is not an object with a string ticker`,
        skipped: true,
      });
      continue;
    }
    const m = entry;
    try {
      markets.push(normaliseMarket(event, m));
    } catch (err) {
      const issue: MarketIssue = {
        ticker: m.ticker,
        ...(asset ? { asset } : {}),
        error: err instanceof Error ? err.message : String(err),
        skipped: true,
      };
      issues.push(issue);
      if (!(err instanceof WorldOpenPriceError)) continue;
      try {
        markets.push(normaliseMarket(event, { ...m, metadata: { ...m.metadata, open_price: null } }));
        issue.skipped = false;
      } catch (again) {
        issue.error += `; ${again instanceof Error ? again.message : String(again)}`;
      }
    }
  }
  return { markets, issues };
}

/** YES redemption value in basis points from the market (top-level, camel or snake case, or metadata). */
function redemptionBps(market: WorldMarket): number | null {
  const raw =
    market.yes_redemption_value ?? market.yesRedemptionValue ?? market.metadata?.yes_redemption_value;
  if (raw === null || raw === undefined) return null;
  const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 10_000) {
    throw new WorldParseError(`${market.ticker}: yes_redemption_value ${String(raw)} is not in 0..10000`);
  }
  return n;
}

/**
 * How a finalized market paid YES: true (10000 bp), false (0 bp), "scalar" (anything between), or null
 * when not finalized or unreadable. yes_redemption_value is authoritative: prices are never consulted
 * when it exists. Only without it do we fall back to `result`, then Up/Down close_price >= open_price.
 * The field names are from World docs, not yet seen on a live key.
 */
export function yesWon(market: WorldMarket): boolean | "scalar" | null {
  if (mapStatus(market.status) !== "resolved") return null;
  const bps = redemptionBps(market);
  if (bps !== null) return bps === 10_000 ? true : bps === 0 ? false : "scalar";
  const result = market.result?.toLowerCase();
  if (result === "yes") return true;
  if (result === "no") return false;
  const open = priceToUsd(market.metadata?.open_price);
  const close = priceToUsd(market.metadata?.close_price);
  return open !== null && close !== null ? close >= open : null;
}

function isMarketEntry(x: unknown): x is WorldMarket {
  return typeof x === "object" && x !== null && typeof (x as { ticker?: unknown }).ticker === "string";
}

function side(snap: WorldPriceSnapshot | null | undefined, key: "bid" | "ask"): number | null {
  const v = snap?.[key];
  if (v === null || v === undefined) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
    throw new WorldParseError(`${key} ${String(v)} is outside [0, 1]`);
  }
  return v;
}

function qty(snap: WorldPriceSnapshot | null | undefined, key: "bidQty" | "askQty"): number | null {
  const v = snap?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Top of book for one outcome mint (YES or NO) from an orderbook response.
 * Prices are already probabilities in [0, 1]; quantities are passed through unchanged
 * (docs do not state their unit). A missing side is null, never 0.
 */
export function normaliseQuote(ob: WorldOrderbookResponse, mint: string, fetchedAt: string): Quote {
  let snap: WorldPriceSnapshot | null;
  if (mint === ob.yesMint) snap = ob.yes;
  else if (mint === ob.noMint) snap = ob.no;
  else throw new WorldParseError(`mint ${mint} is neither yesMint nor noMint of this orderbook`);
  return {
    mint,
    bid: side(snap, "bid"),
    ask: side(snap, "ask"),
    bidSize: qty(snap, "bidQty"),
    askSize: qty(snap, "askQty"),
    source: "world",
    fetchedAt,
  };
}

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

/** Raw u64 (number or numeric string) in 1e-11 USD → USD. null/absent → null. */
export function priceToUsd(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isFinite(n)) throw new WorldParseError("price is not numeric");
  return n / UPDOWN_PRICE_SCALE;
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
    openPriceUsd: series.variant === "updown" ? priceToUsd(market.metadata?.open_price) : null,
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

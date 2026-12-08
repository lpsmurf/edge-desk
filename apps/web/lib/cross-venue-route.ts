// GET /api/cross-venue?ticker=WXBTC60M-26DEC081400-60: Polymarket's live price for the same crypto Up/Down
// window as a World market (same Chainlink rule, same start and end). Read-only and read live: nothing
// fetched from Polymarket is written to disk (Polymarket terms; see README). Display only, no ticket.
import type { PolymarketClient } from "@edge-desk/venue-polymarket";

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
/** World Up/Down ticker: series, then the window's open time in UTC as YYMONDDHHMM, then an optional suffix. */
const TICKER = /^WX([A-Z]{2,10})(15|60)M-(\d{2})([A-Z]{3})(\d{2})(\d{2})(\d{2})(?:-\d{1,3})?$/;
/** Assets Polymarket lists hourly and 15-minute Up/Down markets for (checked 2026-12-08). */
export const PM_ASSETS = new Set(["BTC", "ETH", "SOL", "XRP"]);
const CACHE_MS = 15_000;
const MAX_CACHE = 500;

export interface ParsedTicker {
  asset: string;
  interval: "1h" | "15m";
  openTs: number;
}

/** Asset, window and open time (Unix s) from a World Up/Down ticker; null for anything else. */
export function parseUpDownTicker(ticker: string): ParsedTicker | null {
  const m = TICKER.exec(ticker);
  if (!m) return null;
  const [, asset, win, yy, mon, dd, hh, mm] = m as unknown as string[];
  const month = MONTHS.indexOf(mon as string);
  const ms = Date.UTC(2000 + Number(yy), month, Number(dd), Number(hh), Number(mm));
  if (month < 0 || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  // Reject rolled-over dates such as 31 NOV.
  if (d.getUTCDate() !== Number(dd) || d.getUTCHours() !== Number(hh) || d.getUTCMinutes() !== Number(mm))
    return null;
  const openTs = ms / 1000;
  const lenS = win === "60" ? 3600 : 900;
  if (openTs % lenS !== 0) return null;
  return { asset: asset as string, interval: win === "60" ? "1h" : "15m", openTs };
}

export type CrossVenueResponse =
  | {
      available: true;
      ticker: string;
      slug: string;
      /** Polymarket "Up" best bid / ask / mid (0..1); "Up" is World's YES. */
      upBid: number | null;
      upAsk: number | null;
      upMid: number | null;
      volumeUsd: number | null;
      fetchedAt: string;
      source: string;
    }
  | { available: false; ticker: string; reason: string };

/** Per-ticker cache so many viewers of one idea cost Polymarket one read per 15 s. */
export function createCrossVenueHandler(pm: PolymarketClient, now: () => number = Date.now) {
  const cache = new Map<string, { at: number; body: CrossVenueResponse }>();

  const compute = async (ticker: string): Promise<CrossVenueResponse> => {
    const p = parseUpDownTicker(ticker);
    if (!p) return { available: false, ticker, reason: "Not a World crypto Up/Down market." };
    if (!PM_ASSETS.has(p.asset))
      return { available: false, ticker, reason: `Polymarket has no ${p.asset} Up/Down market.` };
    try {
      const ev = await pm.upDownEvent(p.asset.toLowerCase(), p.interval, p.openTs);
      const e = ev.data;
      if (!e) return { available: false, ticker, reason: "Polymarket has not listed this window." };
      if (e.startTs !== p.openTs || e.endTs - e.startTs !== (p.interval === "1h" ? 3600 : 900))
        return { available: false, ticker, reason: "Polymarket's window does not match World's." };
      if (e.closed) return { available: false, ticker, reason: "Closed on Polymarket." };
      const book = await pm.book(e.upToken);
      const { bid, ask } = book.data;
      return {
        available: true,
        ticker,
        slug: e.slug,
        upBid: bid,
        upAsk: ask,
        upMid: bid !== null && ask !== null ? (bid + ask) / 2 : null,
        volumeUsd: e.volumeUsd,
        fetchedAt: new Date(book.fetchedAtMs).toISOString(),
        source: `Polymarket ${e.slug} (Gamma + CLOB book), read live`,
      };
    } catch (err) {
      const why = err instanceof Error ? err.message : "unknown error";
      return { available: false, ticker, reason: `Could not read Polymarket: ${why.slice(0, 120)}` };
    }
  };

  return async (ticker: string): Promise<CrossVenueResponse> => {
    const hit = cache.get(ticker);
    if (hit && now() - hit.at < CACHE_MS) return hit.body;
    const body = await compute(ticker);
    cache.delete(ticker);
    cache.set(ticker, { at: now(), body });
    if (cache.size > MAX_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return body;
  };
}

/**
 * Polymarket's ask for one World outcome, so both venues are compared on the cost of buying the same side:
 * YES/Up buys Polymarket's Up at its ask; NO/Down buys Down, priced as 1 − Up's bid.
 */
export function pmAskFor(outcome: string, upBid: number | null, upAsk: number | null): number | null {
  if (/^(no|down)$/i.test(outcome)) return upBid === null ? null : 1 - upBid;
  return upAsk;
}

/** How far Polymarket's ask is from World's ask for the same outcome, in whole cents and plain words. */
export function crossVenueVerdict(
  worldAsk: number | null,
  pmAsk: number | null,
): { gapCents: number; text: string } | null {
  if (worldAsk === null || pmAsk === null) return null;
  const gapCents = Math.round((pmAsk - worldAsk) * 100);
  const abs = Math.abs(gapCents);
  if (abs <= 2) return { gapCents, text: `Agrees with World (within ${abs}¢).` };
  return {
    gapCents,
    text: `Differs by ${abs}¢: this side costs ${gapCents > 0 ? "more" : "less"} on Polymarket.`,
  };
}

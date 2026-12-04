// Validation of Polymarket public API responses (untrusted). Pure: no I/O.
// Shapes: https://docs.polymarket.com/market-data/discover-markets.md (Gamma) and
// https://docs.polymarket.com/market-data/prices-order-books.md (CLOB /book), verified live 2026-12-04.

import type { PmEventTeam, PmGameEvent, PmMarket, PmTeamRef } from "@edge-desk/core";
import { z } from "zod";

const str = z.string().max(4000);
const short = z.string().max(300);

const nestedEvent = z
  .object({ slug: short.min(1), title: short.optional(), closed: z.boolean().optional() })
  .passthrough();

const marketSchema = z
  .object({
    slug: short.min(1),
    question: str.optional(),
    sportsMarketType: short.nullish(),
    gameStartTime: short.nullish(),
    outcomes: str.optional(),
    clobTokenIds: str.optional(),
    groupItemTitle: short.nullish(),
    closed: z.boolean().optional(),
    acceptingOrders: z.boolean().nullish(),
    events: z.array(nestedEvent).max(5).optional(),
  })
  .passthrough();

const eventSchema = z
  .object({
    slug: short.min(1),
    title: short.optional(),
    closed: z.boolean().optional(),
    markets: z.array(z.unknown()).max(2000).optional(),
    teams: z.array(z.unknown()).max(10).optional(),
  })
  .passthrough();

const teamSchema = z
  .object({
    name: short.min(1),
    abbreviation: short.nullish(),
    alias: short.nullish(),
    league: short.nullish(),
    ordering: short.nullish(),
  })
  .passthrough();

const DECIMAL = /^(0|[1-9][0-9]{0,9})(\.[0-9]{1,12})?$/;
const levelSchema = z
  .object({ price: z.string().regex(DECIMAL), size: z.string().regex(DECIMAL) })
  .passthrough();
const bookSchema = z
  .object({
    asset_id: z.string().regex(/^[0-9]{1,100}$/),
    timestamp: z
      .string()
      .regex(/^[0-9]{10,16}$/)
      .optional(),
    bids: z.array(levelSchema).max(5000),
    asks: z.array(levelSchema).max(5000),
  })
  .passthrough();

/** Gamma's gameStartTime "2026-12-04 01:00:00+00" (UTC) → Unix ms; anything else → null. */
export function parseGameStart(v: string | null | undefined): number | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(\+00(:00)?|Z)$/.exec(v.trim());
  if (!m) return null;
  const ms = Date.parse(`${m[1]}T${m[2]}Z`);
  return Number.isFinite(ms) ? ms : null;
}

/** Gamma encodes outcomes and clobTokenIds as JSON strings: '["Yes", "No"]'. */
function jsonStringArray(v: string | undefined, max: number): string[] | null {
  if (v === undefined) return null;
  try {
    const a: unknown = JSON.parse(v);
    if (!Array.isArray(a) || a.length > max || !a.every((x) => typeof x === "string" && x.length <= 300))
      return null;
    return a as string[];
  } catch {
    return null;
  }
}

/** One Gamma market → core PmMarket, or null when malformed. */
export function parseMarket(
  raw: unknown,
): (PmMarket & { eventSlug: string | null; eventTitle: string; eventClosed: boolean }) | null {
  const r = marketSchema.safeParse(raw);
  if (!r.success) return null;
  const m = r.data;
  const outcomes = jsonStringArray(m.outcomes, 10);
  const tokenIds = jsonStringArray(m.clobTokenIds, 10);
  if (outcomes === null || tokenIds === null || outcomes.length !== tokenIds.length) return null;
  if (!tokenIds.every((t) => /^[0-9]{1,100}$/.test(t))) return null;
  const ev = m.events?.[0];
  return {
    slug: m.slug,
    question: m.question ?? "",
    sportsMarketType: m.sportsMarketType ?? null,
    gameStartMs: parseGameStart(m.gameStartTime),
    outcomes,
    tokenIds,
    groupItemTitle: m.groupItemTitle ?? null,
    // Missing flags fail closed: an unknown state is treated as closed / not accepting orders.
    closed: m.closed !== false,
    acceptingOrders: m.acceptingOrders === true,
    eventSlug: ev?.slug ?? null,
    eventTitle: ev?.title ?? "",
    eventClosed: ev?.closed !== false,
  };
}

/** A Gamma event (public-search or /events/slug) → core PmGameEvent; malformed markets are dropped. */
export function parseEvent(raw: unknown): PmGameEvent | null {
  const r = eventSchema.safeParse(raw);
  if (!r.success) return null;
  const e = r.data;
  const markets: PmMarket[] = [];
  for (const mk of e.markets ?? []) {
    const p = parseMarket(mk);
    if (p === null) continue;
    const { eventSlug: _s, eventTitle: _t, eventClosed: _c, ...market } = p;
    markets.push(market);
  }
  const teams: PmEventTeam[] = [];
  for (const t of e.teams ?? []) {
    const r = teamSchema.safeParse(t);
    if (!r.success) continue;
    const o = r.data.ordering;
    teams.push({
      name: r.data.name,
      abbreviation: r.data.abbreviation ?? null,
      alias: r.data.alias ?? null,
      ordering: o === "home" || o === "away" ? o : null,
    });
  }
  return {
    slug: e.slug,
    title: e.title ?? "",
    closed: e.closed !== false,
    markets,
    ...(e.teams === undefined ? {} : { teams }),
  };
}

/** Gamma /markets listing → events grouped by their event slug (markets without one are dropped). */
export function groupMarketsByEvent(raw: unknown[]): PmGameEvent[] {
  const byEvent = new Map<string, PmGameEvent>();
  for (const item of raw) {
    const p = parseMarket(item);
    if (p === null || p.eventSlug === null) continue;
    const { eventSlug, eventTitle, eventClosed, ...market } = p;
    let ev = byEvent.get(eventSlug);
    if (!ev) {
      ev = { slug: eventSlug, title: eventTitle, closed: eventClosed, markets: [] };
      byEvent.set(eventSlug, ev);
    }
    ev.closed = ev.closed || eventClosed;
    ev.markets.push(market);
  }
  return [...byEvent.values()];
}

export function parseTeams(raw: unknown): PmTeamRef[] {
  if (!Array.isArray(raw)) return [];
  const out: PmTeamRef[] = [];
  for (const t of raw) {
    const r = teamSchema.safeParse(t);
    if (!r.success) continue;
    out.push({ name: r.data.name, abbreviation: r.data.abbreviation ?? null, alias: r.data.alias ?? null });
  }
  return out;
}

export interface PmBookTop {
  tokenId: string;
  /** highest bid price, null when there are no bids */
  bid: number | null;
  bidSize: number | null;
  /** lowest ask price, null when there are no asks */
  ask: number | null;
  askSize: number | null;
  /** CLOB book timestamp, Unix ms; null when absent */
  bookTsMs: number | null;
}

/**
 * CLOB /book → best bid and ask. Levels are not assumed sorted (docs say bids ascending, asks descending);
 * prices must be in (0, 1). Throws on a malformed book or one for another token.
 */
export function parseBook(raw: unknown, tokenId: string): PmBookTop {
  const r = bookSchema.safeParse(raw);
  if (!r.success) throw new Error("order book response is malformed");
  const b = r.data;
  if (b.asset_id !== tokenId) throw new Error("order book is for a different token");
  const levels = (ls: { price: string; size: string }[]) =>
    ls.map((l) => ({ price: Number(l.price), size: Number(l.size) })).filter((l) => l.size > 0);
  const bids = levels(b.bids);
  const asks = levels(b.asks);
  if ([...bids, ...asks].some((l) => !(l.price > 0 && l.price < 1)))
    throw new Error("order book price outside (0, 1)");
  const bestBid = bids.reduce<{ price: number; size: number } | null>(
    (a, l) => (a === null || l.price > a.price ? l : a),
    null,
  );
  const bestAsk = asks.reduce<{ price: number; size: number } | null>(
    (a, l) => (a === null || l.price < a.price ? l : a),
    null,
  );
  if (bestBid && bestAsk && bestBid.price > bestAsk.price) throw new Error("order book is crossed");
  const ts = b.timestamp === undefined ? null : Number(b.timestamp);
  return {
    tokenId,
    bid: bestBid?.price ?? null,
    bidSize: bestBid?.size ?? null,
    ask: bestAsk?.price ?? null,
    askSize: bestAsk?.size ?? null,
    bookTsMs: ts !== null && Number.isSafeInteger(ts) ? ts : null,
  };
}

// Read-only Polymarket public API client (spec 016 T002). No key, no account, no orders, no disk cache.
// Terms (https://polymarket.com/tos): API data is read live at runtime only, at a modest rate, with a
// generic User-Agent. Nothing fetched here is written to disk; see README.md.

import type { PmGameEvent, PmTeamRef } from "@edge-desk/core";
import { groupMarketsByEvent, type PmBookTop, parseBook, parseEvent, parseTeams } from "./parse.js";

export const GAMMA_URL = "https://gamma-api.polymarket.com";
export const CLOB_URL = "https://clob.polymarket.com";
export const USER_AGENT = "edge-desk";

/** A value read from Polymarket, with where and when (constitution II). */
export interface Sourced<T> {
  data: T;
  source: string;
  fetchedAtMs: number;
}

export type PolymarketErrorKind = "timeout" | "http" | "invalid" | "too-large" | "network";

export class PolymarketError extends Error {
  constructor(
    readonly kind: PolymarketErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "PolymarketError";
  }
}

export interface PolymarketClientOptions {
  fetch?: typeof fetch;
  /** Per-request timeout. Default 8 s. */
  timeoutMs?: number;
  /** Minimum gap between requests from this client (rate-limit friendly). Default 250 ms. */
  minIntervalMs?: number;
  /** Largest response body accepted. Default 8 MB. */
  maxBytes?: number;
  clock?: () => number;
}

export interface PolymarketClient {
  /** Gamma public-search: events matching a free-text query (open events only by default). */
  publicSearch(
    q: string,
    opts?: { limitPerType?: number; includeClosed?: boolean },
  ): Promise<Sourced<PmGameEvent[]>>;
  /** Gamma /events/slug/{slug}; null when not found. */
  eventBySlug(slug: string): Promise<Sourced<PmGameEvent | null>>;
  /** Gamma /teams?league= (paged): names and abbreviations only. */
  teamsByLeague(league: string): Promise<Sourced<PmTeamRef[]>>;
  /** Gamma /markets: every open moneyline market for a league tag, grouped into games. */
  openMoneylineGames(tagId: number): Promise<Sourced<PmGameEvent[]>>;
  /** CLOB /book for one outcome token: best bid and ask with the book timestamp. */
  book(tokenId: string): Promise<Sourced<PmBookTop>>;
  /** Gamma event of a crypto Up/Down market (`<asset>-updown-<1h|15m>-<openTs>`); null when not found. */
  upDownEvent(asset: string, interval: "1h" | "15m", openTs: number): Promise<Sourced<PmUpDown | null>>;
  /** CLOB /prices-history for one outcome token between Unix seconds, one point per `fidelityMin` minutes. */
  pricesHistory(
    tokenId: string,
    range: { startTs: number; endTs: number; fidelityMin: number },
  ): Promise<Sourced<{ t: number; p: number }[]>>;
}

/** A crypto Up/Down market: "Up" wins when the Chainlink TWAP at the end is >= the price at the start. */
export interface PmUpDown {
  slug: string;
  upToken: string;
  downToken: string;
  /** true / false once resolved, null while open or unresolved. */
  upWon: boolean | null;
  closed: boolean;
  startTs: number;
  endTs: number;
  volumeUsd: number | null;
  description: string;
}

/** Parse a Gamma event holding one Up/Down market; throws on a shape it does not recognise. */
export function parseUpDown(raw: unknown, slug: string): PmUpDown {
  const e = raw as { markets?: unknown };
  const m = (Array.isArray(e?.markets) ? e.markets[0] : undefined) as Record<string, unknown> | undefined;
  if (!m) throw new Error("event has no market");
  const arr = (v: unknown): string[] => {
    const x = typeof v === "string" ? (JSON.parse(v) as unknown) : v;
    if (!Array.isArray(x) || !x.every((y) => typeof y === "string")) throw new Error("bad list field");
    return x as string[];
  };
  const outcomes = arr(m.outcomes);
  const tokens = arr(m.clobTokenIds);
  const prices = arr(m.outcomePrices);
  const up = outcomes.indexOf("Up");
  const down = outcomes.indexOf("Down");
  if (up < 0 || down < 0 || tokens.length !== outcomes.length) throw new Error("not an Up/Down market");
  const startTs = Date.parse(String(m.eventStartTime ?? "")) / 1000;
  const endTs = Date.parse(String(m.endDate ?? "")) / 1000;
  if (!Number.isFinite(startTs) || !Number.isFinite(endTs) || endTs <= startTs)
    throw new Error("bad market times");
  const closed = m.closed === true;
  const pu = Number(prices[up]);
  const pd = Number(prices[down]);
  const upWon = closed && pu === 1 && pd === 0 ? true : closed && pu === 0 && pd === 1 ? false : null;
  const vol = Number(m.volume);
  return {
    slug,
    upToken: tokens[up] as string,
    downToken: tokens[down] as string,
    upWon,
    closed,
    startTs,
    endTs,
    volumeUsd: Number.isFinite(vol) ? vol : null,
    description: String(m.description ?? ""),
  };
}

/** Gamma caps a page at 100 items whatever `limit` asks for (seen 2026-12-04). */
const PAGE = 100;
const MAX_PAGES = 30;

export function createPolymarketClient(opts: PolymarketClientOptions = {}): PolymarketClient {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const minIntervalMs = opts.minIntervalMs ?? 250;
  const maxBytes = opts.maxBytes ?? 8_000_000;
  const clock = opts.clock ?? Date.now;
  // Requests from one client are serialised and spaced by minIntervalMs.
  let queue: Promise<unknown> = Promise.resolve();
  let lastAt = 0;

  const getJson = (url: string): Promise<{ json: unknown; fetchedAtMs: number }> => {
    const run = async () => {
      const wait = lastAt + minIntervalMs - clock();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastAt = clock();
      let res: Response;
      try {
        res = await doFetch(url, {
          headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const name = err instanceof Error ? err.name : "";
        if (name === "TimeoutError" || name === "AbortError") {
          throw new PolymarketError("timeout", `Polymarket did not answer within ${timeoutMs} ms`);
        }
        throw new PolymarketError("network", "could not reach Polymarket");
      }
      const fetchedAtMs = clock();
      if (res.status === 404) return { json: null, fetchedAtMs };
      if (!res.ok) throw new PolymarketError("http", `Polymarket answered HTTP ${res.status}`);
      const len = Number(res.headers.get("content-length") ?? "0");
      if (len > maxBytes) throw new PolymarketError("too-large", "Polymarket response too large");
      const text = await res.text();
      if (text.length > maxBytes) throw new PolymarketError("too-large", "Polymarket response too large");
      try {
        return { json: JSON.parse(text) as unknown, fetchedAtMs };
      } catch {
        throw new PolymarketError("invalid", "Polymarket response is not JSON");
      }
    };
    const p = queue.then(run, run);
    queue = p.catch(() => undefined);
    return p;
  };

  const enc = encodeURIComponent;

  return {
    async publicSearch(q, o = {}) {
      const limit = Math.min(Math.max(1, Math.floor(o.limitPerType ?? 10)), 50);
      const status = o.includeClosed ? "" : "&events_status=active";
      const url = `${GAMMA_URL}/public-search?q=${enc(q.slice(0, 200))}&limit_per_type=${limit}${status}`;
      const { json, fetchedAtMs } = await getJson(url);
      const events = (json as { events?: unknown } | null)?.events;
      const data = Array.isArray(events)
        ? events.map(parseEvent).filter((e): e is PmGameEvent => e !== null)
        : [];
      return { data, source: `Polymarket Gamma public-search "${q.slice(0, 80)}"`, fetchedAtMs };
    },

    async eventBySlug(slug) {
      if (!/^[a-z0-9-]{1,200}$/.test(slug))
        throw new PolymarketError("invalid", "event slug must be lowercase a-z, 0-9 and -");
      const { json, fetchedAtMs } = await getJson(`${GAMMA_URL}/events/slug/${slug}`);
      return {
        data: json === null ? null : parseEvent(json),
        source: `Polymarket Gamma event ${slug}`,
        fetchedAtMs,
      };
    },

    async teamsByLeague(league) {
      if (!/^[a-z0-9]{1,20}$/.test(league)) throw new PolymarketError("invalid", "league must be a-z0-9");
      const teams: PmTeamRef[] = [];
      let fetchedAtMs = clock();
      for (let page = 0; page < MAX_PAGES; page++) {
        const r = await getJson(`${GAMMA_URL}/teams?league=${league}&limit=100&offset=${page * 100}`);
        fetchedAtMs = r.fetchedAtMs;
        const batch = Array.isArray(r.json) ? r.json : [];
        teams.push(...parseTeams(batch));
        if (batch.length < 100) break;
      }
      return { data: teams, source: `Polymarket Gamma teams league=${league}`, fetchedAtMs };
    },

    async openMoneylineGames(tagId) {
      if (!Number.isSafeInteger(tagId) || tagId <= 0)
        throw new PolymarketError("invalid", "tagId must be a positive integer");
      const raw: unknown[] = [];
      let fetchedAtMs = clock();
      for (let page = 0; page < MAX_PAGES; page++) {
        const r = await getJson(
          `${GAMMA_URL}/markets?sports_market_types=moneyline&closed=false&tag_id=${tagId}&limit=${PAGE}&offset=${page * PAGE}`,
        );
        fetchedAtMs = r.fetchedAtMs;
        const batch = Array.isArray(r.json) ? r.json : [];
        raw.push(...batch);
        if (batch.length < PAGE) break;
      }
      return {
        data: groupMarketsByEvent(raw),
        source: `Polymarket Gamma open moneyline markets tag=${tagId}`,
        fetchedAtMs,
      };
    },

    async upDownEvent(asset, interval, openTs) {
      if (!/^[a-z]{2,10}$/.test(asset)) throw new PolymarketError("invalid", "asset must be a-z");
      if (!Number.isInteger(openTs) || openTs <= 0)
        throw new PolymarketError("invalid", "openTs must be Unix seconds");
      const slug = `${asset}-updown-${interval}-${openTs}`;
      const { json, fetchedAtMs } = await getJson(`${GAMMA_URL}/events/slug/${slug}`);
      let data: PmUpDown | null = null;
      if (json !== null) {
        try {
          data = parseUpDown(json, slug);
        } catch (err) {
          throw new PolymarketError("invalid", err instanceof Error ? err.message : "invalid Up/Down event");
        }
      }
      return { data, source: `Polymarket Gamma event ${slug}`, fetchedAtMs };
    },

    async pricesHistory(tokenId, { startTs, endTs, fidelityMin }) {
      if (!/^[0-9]{1,100}$/.test(tokenId))
        throw new PolymarketError("invalid", "token id must be decimal digits");
      const qs = new URLSearchParams({
        market: tokenId,
        startTs: String(Math.trunc(startTs)),
        endTs: String(Math.trunc(endTs)),
        fidelity: String(Math.trunc(fidelityMin)),
      });
      const { json, fetchedAtMs } = await getJson(`${CLOB_URL}/prices-history?${qs}`);
      const hist = (json as { history?: unknown } | null)?.history;
      if (!Array.isArray(hist)) throw new PolymarketError("invalid", "price history missing");
      const data = hist
        .filter(
          (h): h is { t: number; p: number } =>
            typeof h?.t === "number" && typeof h?.p === "number" && h.p >= 0 && h.p <= 1,
        )
        .map((h) => ({ t: h.t, p: h.p }))
        .sort((a, b) => a.t - b.t);
      return { data, source: "Polymarket CLOB prices-history", fetchedAtMs };
    },

    async book(tokenId) {
      if (!/^[0-9]{1,100}$/.test(tokenId))
        throw new PolymarketError("invalid", "token id must be decimal digits");
      const { json, fetchedAtMs } = await getJson(`${CLOB_URL}/book?token_id=${tokenId}`);
      if (json === null) throw new PolymarketError("http", "no order book for this token");
      try {
        return { data: parseBook(json, tokenId), source: "Polymarket CLOB book", fetchedAtMs };
      } catch (err) {
        throw new PolymarketError("invalid", err instanceof Error ? err.message : "invalid order book");
      }
    },
  };
}

import type { Market, Quote } from "@edge-desk/core";
import { normaliseEvent, normaliseQuote } from "./normalise.js";
import type { WorldEvent, WorldEventsResponse, WorldOrderbookResponse } from "./types.js";

const DEFAULT_BASE_URL = "https://api.world.xyz";
const TIMEOUT_MS = 5_000;
const RETRY_DELAY_MS = 300;
const PAGE_LIMIT = 100;
const MAX_PAGES = 20;

export type WorldErrorKind = "config" | "http" | "network" | "timeout" | "parse";

export class WorldError extends Error {
  constructor(
    readonly kind: WorldErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(`world: ${message}`);
    this.name = "WorldError";
  }
}

export interface WorldClientOptions {
  /** Defaults to process.env.WORLD_API_KEY, read here only. Missing key throws on the first live call. */
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Backoff sleep; injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export interface WorldClient {
  /** Active events of one series, markets inlined, all pages. */
  listActiveEvents(seriesTicker: string): Promise<WorldEvent[]>;
  /** Same, normalised to core markets. */
  listActiveMarkets(seriesTicker: string): Promise<Market[]>;
  getOrderbook(marketTicker: string): Promise<WorldOrderbookResponse>;
  /** Accepts a YES or NO outcome mint; the response covers both sides. */
  getOrderbookByMint(mint: string): Promise<WorldOrderbookResponse>;
  /** Top of book for one outcome mint. */
  getQuote(mint: string): Promise<Quote>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createWorldClient(options: WorldClientOptions = {}): WorldClient {
  const apiKey = options.apiKey ?? process.env.WORLD_API_KEY;
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => new Date());

  async function attempt(url: string, key: string): Promise<Response> {
    try {
      return await fetchImpl(url, {
        headers: { "x-api-key": key, accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        throw new WorldError("timeout", `request timed out after ${TIMEOUT_MS} ms: ${url}`);
      }
      throw new WorldError("network", `request failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function getJson<T>(path: string): Promise<T> {
    if (!apiKey) {
      throw new WorldError("config", "WORLD_API_KEY is not set; pass apiKey or export WORLD_API_KEY");
    }
    const url = `${baseUrl}${path}`;
    let res = await attempt(url, apiKey);
    if (res.status === 429 || res.status >= 500) {
      await sleep(RETRY_DELAY_MS);
      res = await attempt(url, apiKey);
    }
    if (!res.ok) throw new WorldError("http", `GET ${path} -> HTTP ${res.status}`, res.status);
    // The fetch signal may not cover the body (custom fetchImpl), so the body read gets its own hard deadline.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bodyTimeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new WorldError("timeout", `GET ${path}: body not read within ${TIMEOUT_MS} ms`)),
        TIMEOUT_MS,
      );
    });
    try {
      return (await Promise.race([res.json(), bodyTimeout])) as T;
    } catch (err) {
      if (err instanceof WorldError) throw err;
      const name = err instanceof Error ? err.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        throw new WorldError("timeout", `GET ${path}: body timed out after ${TIMEOUT_MS} ms`);
      }
      throw new WorldError("parse", `GET ${path}: response is not JSON`);
    } finally {
      clearTimeout(timer);
    }
  }

  const getOrderbook = (marketTicker: string) =>
    getJson<WorldOrderbookResponse>(`/api/v1/market/${encodeURIComponent(marketTicker)}/orderbook`);
  const getOrderbookByMint = (mint: string) =>
    getJson<WorldOrderbookResponse>(`/api/v1/market/by-mint/${encodeURIComponent(mint)}/orderbook`);

  async function listActiveEvents(seriesTicker: string): Promise<WorldEvent[]> {
    const events: WorldEvent[] = [];
    let cursor: number | null = 0;
    for (let page = 0; page < MAX_PAGES && cursor !== null; page++) {
      const qs = new URLSearchParams({
        seriesTicker,
        status: "active",
        withNestedMarkets: "true",
        limit: String(PAGE_LIMIT),
        cursor: String(cursor),
      });
      const res: WorldEventsResponse = await getJson<WorldEventsResponse>(`/api/v1/events?${qs}`);
      events.push(...res.events);
      cursor = res.events.length === 0 ? null : (res.cursor ?? null);
    }
    return events;
  }

  return {
    listActiveEvents,
    async listActiveMarkets(seriesTicker) {
      return (await listActiveEvents(seriesTicker)).flatMap(normaliseEvent);
    },
    getOrderbook,
    getOrderbookByMint,
    async getQuote(mint) {
      const ob = await getOrderbookByMint(mint);
      return normaliseQuote(ob, mint, now().toISOString());
    },
  };
}

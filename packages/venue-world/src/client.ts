import type { Market, Quote } from "@edge-desk/core";
import { type MarketList, normaliseEventsLenient, normaliseQuote, yesWon } from "./normalise.js";
import type { WorldEvent, WorldEventsResponse, WorldOrderbookResponse } from "./types.js";

const DEFAULT_BASE_URL = "https://api.world.xyz";
const TIMEOUT_MS = 5_000;
const RETRY_DELAY_MS = 300;
const PAGE_LIMIT = 100;
const MAX_PAGES = 20;

export type WorldErrorKind = "config" | "http" | "network" | "timeout" | "aborted" | "parse";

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
  /** Injectable for tests; must honour `init.signal`. */
  fetchImpl?: typeof fetch;
  /** Backoff sleep; injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

/** Per-call options: aborting `signal` cancels the in-flight request (body read included) and stops retries and paging. */
export interface ReadOptions {
  signal?: AbortSignal;
}

export interface WorldClient {
  /** Active events of one series, markets inlined, all pages. */
  listActiveEvents(seriesTicker: string, opts?: ReadOptions): Promise<WorldEvent[]>;
  /** Finalized markets of one series with who won (unverified against a live key). */
  listResolutions(
    seriesTicker: string,
    opts?: ReadOptions,
  ): Promise<{ ticker: string; yesWon: boolean | "scalar" }[]>;
  /** Same, normalised to core markets; unparseable markets are dropped but counted and reported. */
  listActiveMarkets(seriesTicker: string, opts?: ReadOptions): Promise<MarketList>;
  getOrderbook(marketTicker: string, opts?: ReadOptions): Promise<WorldOrderbookResponse>;
  /** Accepts a YES or NO outcome mint; the response covers both sides. */
  getOrderbookByMint(mint: string, opts?: ReadOptions): Promise<WorldOrderbookResponse>;
  /** Top of book for one outcome mint. */
  getQuote(mint: string, opts?: ReadOptions): Promise<Quote>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Rejects with `toError()` as soon as `signal` aborts; the listener is removed when `p` settles. */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal, toError: () => Error): Promise<T> {
  if (signal.aborted) return Promise.reject(toError());
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(toError());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([p, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

export function createWorldClient(options: WorldClientOptions = {}): WorldClient {
  const apiKey = options.apiKey ?? process.env.WORLD_API_KEY;
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => new Date());

  const abortedError = (path: string, reason: unknown) =>
    reason instanceof WorldError
      ? reason
      : new WorldError(
          "aborted",
          `GET ${path} aborted: ${reason instanceof Error ? reason.message : "cancelled"}`,
        );

  /**
   * One attempt: fetch and body read share one AbortController, aborted after TIMEOUT_MS or when the
   * caller's signal aborts, so a stalled body is cancelled, not abandoned.
   */
  async function attempt(
    path: string,
    key: string,
    outer?: AbortSignal,
  ): Promise<{ status: number; data?: unknown }> {
    if (outer?.aborted) throw abortedError(path, outer.reason);
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new WorldError("timeout", `GET ${path} timed out after ${TIMEOUT_MS} ms`)),
      TIMEOUT_MS,
    );
    timer.unref?.();
    const onAbort = () => controller.abort(outer?.reason);
    outer?.addEventListener("abort", onAbort, { once: true });
    const fail = () => abortedError(path, controller.signal.reason);
    try {
      let res: Response;
      try {
        res = await untilAborted(
          fetchImpl(`${baseUrl}${path}`, {
            headers: { "x-api-key": key, accept: "application/json" },
            signal: controller.signal,
          }),
          controller.signal,
          fail,
        );
      } catch (err) {
        if (controller.signal.aborted) throw fail();
        throw new WorldError(
          "network",
          `request failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return { status: res.status };
      }
      try {
        return { status: res.status, data: await untilAborted(res.json(), controller.signal, fail) };
      } catch (err) {
        if (controller.signal.aborted) throw fail();
        if (err instanceof WorldError) throw err;
        throw new WorldError("parse", `GET ${path}: response is not JSON`);
      }
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onAbort);
    }
  }

  async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
    if (!apiKey) {
      throw new WorldError("config", "WORLD_API_KEY is not set; pass apiKey or export WORLD_API_KEY");
    }
    let res = await attempt(path, apiKey, signal);
    if (res.status === 429 || res.status >= 500) {
      const backoff = sleep(RETRY_DELAY_MS);
      await (signal ? untilAborted(backoff, signal, () => abortedError(path, signal.reason)) : backoff);
      res = await attempt(path, apiKey, signal);
    }
    if (res.status < 200 || res.status >= 300) {
      throw new WorldError("http", `GET ${path} -> HTTP ${res.status}`, res.status);
    }
    return res.data as T;
  }

  const getOrderbook = (marketTicker: string, opts?: ReadOptions) =>
    getJson<WorldOrderbookResponse>(
      `/api/v1/market/${encodeURIComponent(marketTicker)}/orderbook`,
      opts?.signal,
    );
  const getOrderbookByMint = (mint: string, opts?: ReadOptions) =>
    getJson<WorldOrderbookResponse>(
      `/api/v1/market/by-mint/${encodeURIComponent(mint)}/orderbook`,
      opts?.signal,
    );

  async function listEvents(seriesTicker: string, status: string, opts?: ReadOptions): Promise<WorldEvent[]> {
    const events: WorldEvent[] = [];
    let cursor: number | null = 0;
    for (let page = 0; page < MAX_PAGES && cursor !== null; page++) {
      const qs = new URLSearchParams({
        seriesTicker,
        status,
        withNestedMarkets: "true",
        limit: String(PAGE_LIMIT),
        cursor: String(cursor),
      });
      // getJson refuses to start once the signal has aborted, which also ends paging.
      const res: WorldEventsResponse = await getJson<WorldEventsResponse>(
        `/api/v1/events?${qs}`,
        opts?.signal,
      );
      events.push(...res.events);
      cursor = res.events.length === 0 ? null : (res.cursor ?? null);
    }
    return events;
  }

  const listActiveEvents = (seriesTicker: string, opts?: ReadOptions) =>
    listEvents(seriesTicker, "active", opts);

  return {
    listActiveEvents,
    async listResolutions(seriesTicker, opts) {
      return (await listEvents(seriesTicker, "finalized", opts)).flatMap((e) =>
        (e.markets ?? []).flatMap((m) => {
          const won = yesWon(m);
          return won === null ? [] : [{ ticker: m.ticker, yesWon: won }];
        }),
      );
    },
    async listActiveMarkets(seriesTicker, opts) {
      return normaliseEventsLenient(await listActiveEvents(seriesTicker, opts));
    },
    getOrderbook,
    getOrderbookByMint,
    async getQuote(mint, opts) {
      const ob = await getOrderbookByMint(mint, opts);
      return normaliseQuote(ob, mint, now().toISOString());
    },
  };
}

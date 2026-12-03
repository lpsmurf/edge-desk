import { PhoenixHttpClient } from "@ellipsis-labs/rise";

/** Read-only Phoenix perps access. No orders, no signing, no keys. */

export type CandleInterval = "1m" | "5m" | "15m" | "1h" | "4h" | "1d";

const INTERVAL_MS: Record<CandleInterval, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
  "1d": 86_400_000,
};

export interface MarketSnapshot {
  symbol: string;
  /** USD */
  markPrice: number;
  /** USD; Phoenix oracle price */
  indexPrice: number;
  /** Per funding interval, as returned by Phoenix `current_funding_rate` */
  fundingRate: number;
  source: "phoenix";
  /** ISO timestamp of the exchange stats record */
  fetchedAt: string;
}

export interface Candle {
  /** Candle start, ms since epoch */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** True once the candle bucket is closed; false for the still-forming bar */
  isFinal: boolean;
}

export interface TraderTrade {
  signature: string | null;
  symbol: string;
  /** ms since epoch */
  timestamp: number;
  price: number;
  /** Signed base-lot delta as reported (string in API, kept as number) */
  baseLotsDelta: number;
  realizedPnl: number;
  fees: number;
  liquidity: "maker" | "taker";
  tradeType: string;
}

/** Per-call options: aborting `signal` cancels the request, body read included. */
export interface ReadOptions {
  signal?: AbortSignal;
  /** Caller's overall deadline (epoch ms); a 429 wait that would pass it fails fast instead. */
  deadlineAt?: number;
}

export interface PhoenixReader {
  getMarketSnapshot(symbol: string, opts?: ReadOptions): Promise<MarketSnapshot>;
  getRecentCandles(
    symbol: string,
    interval: CandleInterval,
    limit: number,
    opts?: ReadOptions,
  ): Promise<Candle[]>;
  /** Closed-and-forming candles in [fromMs, toMs), paged, sorted by time, de-duplicated. */
  getCandlesRange(
    symbol: string,
    interval: CandleInterval,
    fromMs: number,
    toMs: number,
    opts?: ReadOptions,
  ): Promise<Candle[]>;
  /** Public on-chain-derived history; no auth needed to read. */
  getTraderTradeHistory(authority: string, limit?: number, opts?: ReadOptions): Promise<TraderTrade[]>;
}

/** A Phoenix response field is missing, not numeric or out of range. */
export class PhoenixParseError extends Error {
  constructor(message: string) {
    super(`phoenix: ${message}`);
    this.name = "PhoenixParseError";
  }
}

/** Coerce number | string | bigint to a finite number, or throw naming the field. */
export function toNumber(value: unknown, field: string): number {
  let n: number;
  if (typeof value === "number") n = value;
  else if (typeof value === "bigint") n = Number(value);
  else if (typeof value === "string" && value.trim() !== "") n = Number(value);
  else throw new PhoenixParseError(`${field} is missing or not numeric`);
  if (!Number.isFinite(n)) throw new PhoenixParseError(`${field} is not finite`);
  return n;
}

/** Same as toNumber, but a price must be > 0: a zero mark or close would price garbage. */
export function toPrice(value: unknown, field: string): number {
  const n = toNumber(value, field);
  if (n <= 0) throw new PhoenixParseError(`${field} must be > 0, got ${n}`);
  return n;
}

export function normaliseMarketStats(
  raw: {
    mark_price: unknown;
    oracle_price: unknown;
    current_funding_rate: unknown;
    timestamp_ms: unknown;
  },
  symbol: string,
): MarketSnapshot {
  return {
    symbol,
    markPrice: toPrice(raw.mark_price, "mark_price"),
    indexPrice: toPrice(raw.oracle_price, "oracle_price"),
    fundingRate: toNumber(raw.current_funding_rate, "current_funding_rate"),
    source: "phoenix",
    fetchedAt: new Date(toNumber(raw.timestamp_ms, "timestamp_ms")).toISOString(),
  };
}

export function normaliseCandle(raw: {
  time: unknown;
  open: unknown;
  high: unknown;
  low: unknown;
  close: unknown;
  isFinal?: unknown;
}): Candle {
  return {
    t: toNumber(raw.time, "candle.time"),
    o: toPrice(raw.open, "candle.open"),
    h: toPrice(raw.high, "candle.high"),
    l: toPrice(raw.low, "candle.low"),
    c: toPrice(raw.close, "candle.close"),
    // Missing flag is treated as not final so a forming bar is never trusted as closed.
    isFinal: raw.isFinal === true,
  };
}

export interface CandlePage {
  bars: Parameters<typeof normaliseCandle>[0][];
  page: { hasMore: boolean; nextCursor?: string };
}

/** Server max is 10,000 bars per page. */
export const CANDLE_PAGE_LIMIT = 10_000;
export const MAX_CANDLE_PAGES = 1_000;

export type CandlePagingErrorKind = "repeated-cursor" | "missing-cursor" | "page-cap";

/** History could not be fetched completely; the partial result is never returned. */
export class CandlePagingError extends Error {
  constructor(
    readonly kind: CandlePagingErrorKind,
    message: string,
  ) {
    super(`phoenix candle paging: ${message}`);
    this.name = "CandlePagingError";
  }
}

/** Follow cursors until exhausted; sort ascending by time; keep one candle per time (final wins). */
export async function collectCandlePages(
  fetchPage: (cursor: string | undefined) => Promise<CandlePage>,
): Promise<Candle[]> {
  const byTime = new Map<number, Candle>();
  let cursor: string | undefined;
  const visited = new Set<string>();
  for (let i = 0; i < MAX_CANDLE_PAGES; i++) {
    const res = await fetchPage(cursor);
    for (const raw of res.bars) {
      const c = normaliseCandle(raw);
      const prev = byTime.get(c.t);
      if (!prev || (c.isFinal && !prev.isFinal) || c.isFinal === prev.isFinal) byTime.set(c.t, c);
    }
    if (!res.page.hasMore) return [...byTime.values()].sort((a, b) => a.t - b.t);
    const next = res.page.nextCursor;
    if (!next) throw new CandlePagingError("missing-cursor", "hasMore is true but no nextCursor was given");
    if (visited.has(next) || next === cursor) {
      throw new CandlePagingError("repeated-cursor", `cursor ${next.slice(0, 40)} was already visited`);
    }
    visited.add(next);
    cursor = next;
  }
  throw new CandlePagingError("page-cap", `still more pages after ${MAX_CANDLE_PAGES} pages`);
}

export function normaliseTrade(raw: {
  signature: string | null;
  marketSymbol: string;
  timestamp: unknown;
  price: unknown;
  baseLotsDelta: unknown;
  realizedPnl: unknown;
  fees: unknown;
  liquidity: "maker" | "taker";
  tradeType: string;
}): TraderTrade {
  return {
    signature: raw.signature,
    symbol: raw.marketSymbol,
    timestamp: toNumber(raw.timestamp, "trade.timestamp"),
    price: toNumber(raw.price, "trade.price"),
    baseLotsDelta: toNumber(raw.baseLotsDelta, "trade.baseLotsDelta"),
    realizedPnl: toNumber(raw.realizedPnl, "trade.realizedPnl"),
    fees: toNumber(raw.fees, "trade.fees"),
    liquidity: raw.liquidity,
    tradeType: raw.tradeType,
  };
}

export const DEFAULT_TIMEOUT_MS = 5_000;

/** A Phoenix read did not finish (headers and body) within its deadline. */
export class PhoenixTimeoutError extends Error {
  constructor(
    readonly label: string,
    readonly timeoutMs: number,
  ) {
    super(`phoenix: ${label} timed out after ${timeoutMs} ms`);
    this.name = "PhoenixTimeoutError";
  }
}

/**
 * Rejects with PhoenixTimeoutError if `promise` has not settled after `ms`, aborting `controller`
 * (when given) so the underlying request is cancelled rather than abandoned. The timer is cleared on
 * settle and never keeps the process alive.
 */
export function withDeadline<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
  controller?: AbortController,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new PhoenixTimeoutError(label, ms);
      controller?.abort(err);
      reject(err);
    }, ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Phoenix kept answering 429 (or asked us to wait past the deadline). */
export class PhoenixRateLimitError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number | null,
  ) {
    super(`phoenix: ${message}`);
    this.name = "PhoenixRateLimitError";
  }
}

/** Retries after a 429, each waiting Retry-After or this fallback. */
export const RATE_LIMIT_BACKOFF_MS = [300, 900];

/** Same identity header the Rise SDK sends (static for the pinned SDK version 0.11.1). */
const CLIENT_HEADER = { "X-Phoenix-Client": "language=typescript;sdk=@ellipsis-labs/rise;version=0.11.1" };

/** Retry-After as ms (delta-seconds or HTTP date), null when absent or unreadable. */
export function retryAfterMs(header: string | null, nowMs: number): number | null {
  if (header === null || header.trim() === "") return null;
  const sec = Number(header);
  if (Number.isFinite(sec)) return Math.max(0, sec * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
}

/** Sleep that rejects with the abort reason; clears its timer and listener on settle, never holds the process. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  const reason = () => (signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
  if (signal?.aborted) return Promise.reject(reason());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(reason());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Minimal transport the SDK sub-clients call; same contract as the SDK's HttpTransport. */
interface Transport {
  fetch(
    method: string,
    endpoint: string,
    options?: { params?: unknown; headers?: Record<string, string> },
    body?: unknown,
  ): Promise<Response>;
}

type Markets = ReturnType<PhoenixHttpClient["markets"]>;
type Candles = ReturnType<PhoenixHttpClient["candles"]>;
type Trades = ReturnType<PhoenixHttpClient["trades"]>;

function appendParams(url: URL, params: unknown): void {
  if (params instanceof URLSearchParams) {
    for (const [k, v] of params) url.searchParams.append(k, v);
    return;
  }
  if (typeof params !== "object" || params === null) return;
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) for (const item of v) url.searchParams.append(k, String(item));
    else url.searchParams.set(k, String(v));
  }
}

export interface PhoenixReaderOptions {
  apiUrl?: string;
  /** Hard deadline per reader call, including body parsing. Default 5000 ms. */
  timeoutMs?: number;
  /** Injectable for tests; must honour `init.signal`. */
  fetchImpl?: typeof fetch;
}

/**
 * REST-only reader: no WebSocket, so nothing keeps the process alive.
 * The SDK's own transport clears its timeout after headers and takes no AbortSignal, so we keep its
 * endpoint and schema code (its sub-clients) but give them our transport: one AbortController per
 * call covers fetch and body, aborted on timeout or when the caller's signal aborts.
 */
export function createPhoenixReader(options: PhoenixReaderOptions = {}): PhoenixReader {
  const apiUrl = (options.apiUrl ?? "https://perp-api.phoenix.trade").replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  // Only used to reach the sub-client classes, which the package does not export.
  const sdk = new PhoenixHttpClient({ apiUrl });
  const MarketsClient = sdk.markets().constructor as new (t: Transport) => Markets;
  const CandlesClient = sdk.candles().constructor as new (t: Transport) => Candles;
  const TradesClient = sdk.trades().constructor as new (t: Transport) => Trades;
  /** Shared by every call of this reader: after a 429 nobody hits Phoenix until it has passed. */
  let cooldownUntil = 0;

  /** One request with bounded, abort-aware 429 handling (GET only, max RATE_LIMIT_BACKOFF_MS.length retries). */
  async function send(
    url: string,
    init: RequestInit,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const wait = cooldownUntil - Date.now();
      if (wait > 0) {
        if (Date.now() + wait > deadlineAt) {
          throw new PhoenixRateLimitError(`rate-limit cooldown of ${wait} ms exceeds the deadline`, wait);
        }
        await abortableSleep(wait, signal);
      }
      const res = await fetchImpl(url, { ...init, signal });
      const fallback = RATE_LIMIT_BACKOFF_MS[attempt];
      if (res.status !== 429 || init.method !== "GET") return res;
      await res.body?.cancel().catch(() => undefined);
      const asked = retryAfterMs(res.headers.get("retry-after"), Date.now());
      if (fallback === undefined) {
        throw new PhoenixRateLimitError(`HTTP 429 after ${attempt} retries`, asked);
      }
      const delay = asked ?? fallback;
      cooldownUntil = Math.max(cooldownUntil, Date.now() + delay);
      if (Date.now() + delay > deadlineAt) {
        throw new PhoenixRateLimitError(`HTTP 429, Retry-After ${delay} ms exceeds the deadline`, delay);
      }
    }
  }

  async function call<T>(
    label: string,
    opts: ReadOptions | undefined,
    run: (t: Transport) => Promise<T>,
  ): Promise<T> {
    const outer = opts?.signal;
    if (outer?.aborted)
      throw outer.reason instanceof Error ? outer.reason : new Error(`phoenix: ${label} aborted`);
    const controller = new AbortController();
    const onAbort = () => controller.abort(outer?.reason);
    outer?.addEventListener("abort", onAbort, { once: true });
    const deadlineAt = Math.min(Date.now() + timeoutMs, opts?.deadlineAt ?? Number.POSITIVE_INFINITY);
    const transport: Transport = {
      fetch(method, endpoint, reqOpts, body) {
        const url = new URL(`${apiUrl}${endpoint}`);
        appendParams(url, reqOpts?.params);
        return send(
          url.toString(),
          {
            method: method.toUpperCase(),
            headers: { accept: "application/json", ...CLIENT_HEADER, ...reqOpts?.headers },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          },
          controller.signal,
          deadlineAt,
        );
      },
    };
    // A transport that ignores the signal still cannot hang us: the race rejects on abort.
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => {
        const r = controller.signal.reason;
        reject(r instanceof Error ? r : new Error(`phoenix: ${label} aborted`));
      });
    });
    aborted.catch(() => undefined);
    try {
      return await withDeadline(Promise.race([run(transport), aborted]), timeoutMs, label, controller);
    } finally {
      outer?.removeEventListener("abort", onAbort);
    }
  }

  return {
    getMarketSnapshot(symbol, opts) {
      return call(`market stats ${symbol}`, opts, async (t) =>
        normaliseMarketStats(await new MarketsClient(t).getLatestMarketStats(symbol), symbol),
      );
    },
    getRecentCandles(symbol, interval, limit, opts) {
      const step = INTERVAL_MS[interval];
      const to = Date.now() + step;
      return call(`candles ${symbol} ${interval}`, opts, async (t) => {
        const res = await new CandlesClient(t).getCandlesV2(symbol, {
          timeframe: interval,
          from: to - step * (limit + 1),
          to,
          limit: limit + 1,
        });
        return res.bars.slice(-limit).map(normaliseCandle);
      });
    },
    getCandlesRange(symbol, interval, fromMs, toMs, opts) {
      // Deadline per page: a long range is many pages, each must answer in time.
      return collectCandlePages((cursor) =>
        call(`candles range ${symbol} ${interval}`, opts, (t) =>
          new CandlesClient(t).getCandlesV2(
            symbol,
            cursor
              ? { cursor }
              : {
                  timeframe: interval,
                  from: fromMs,
                  to: toMs,
                  limit: CANDLE_PAGE_LIMIT,
                  includePartial: true,
                },
          ),
        ),
      );
    },
    getTraderTradeHistory(authority, limit = 50, opts) {
      return call("trader trade history", opts, async (t) =>
        (await new TradesClient(t).getTraderTradesHistory(authority, { limit })).data.map(normaliseTrade),
      );
    },
  };
}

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

export interface PhoenixReader {
  getMarketSnapshot(symbol: string): Promise<MarketSnapshot>;
  getRecentCandles(symbol: string, interval: CandleInterval, limit: number): Promise<Candle[]>;
  /** Public on-chain-derived history; no auth needed to read. */
  getTraderTradeHistory(authority: string, limit?: number): Promise<TraderTrade[]>;
}

/** Coerce number | string | bigint to a finite number, or throw naming the field. */
export function toNumber(value: unknown, field: string): number {
  let n: number;
  if (typeof value === "number") n = value;
  else if (typeof value === "bigint") n = Number(value);
  else if (typeof value === "string" && value.trim() !== "") n = Number(value);
  else throw new Error(`phoenix: ${field} is missing or not numeric`);
  if (!Number.isFinite(n)) throw new Error(`phoenix: ${field} is not finite`);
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
    markPrice: toNumber(raw.mark_price, "mark_price"),
    indexPrice: toNumber(raw.oracle_price, "oracle_price"),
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
    o: toNumber(raw.open, "candle.open"),
    h: toNumber(raw.high, "candle.high"),
    l: toNumber(raw.low, "candle.low"),
    c: toNumber(raw.close, "candle.close"),
    // Missing flag is treated as not final so a forming bar is never trusted as closed.
    isFinal: raw.isFinal === true,
  };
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
 * Rejects with PhoenixTimeoutError if `promise` has not settled after `ms`. The SDK clears its own
 * timeout once headers arrive, so a stalled body would otherwise hang forever.
 */
export function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PhoenixTimeoutError(label, ms)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export interface PhoenixReaderOptions {
  apiUrl?: string;
  /** Hard deadline per reader call, including body parsing. Default 5000 ms. */
  timeoutMs?: number;
}

/** REST-only reader: no WebSocket, so nothing keeps the process alive. */
export function createPhoenixReader(options: PhoenixReaderOptions = {}): PhoenixReader {
  const api = new PhoenixHttpClient({ apiUrl: options.apiUrl ?? "https://perp-api.phoenix.trade" });
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    getMarketSnapshot(symbol) {
      return withDeadline(
        (async () => normaliseMarketStats(await api.markets().getLatestMarketStats(symbol), symbol))(),
        timeoutMs,
        `market stats ${symbol}`,
      );
    },
    getRecentCandles(symbol, interval, limit) {
      const step = INTERVAL_MS[interval];
      const to = Date.now() + step;
      return withDeadline(
        (async () => {
          const res = await api.candles().getCandlesV2(symbol, {
            timeframe: interval,
            from: to - step * (limit + 1),
            to,
            limit: limit + 1,
          });
          return res.bars.slice(-limit).map(normaliseCandle);
        })(),
        timeoutMs,
        `candles ${symbol} ${interval}`,
      );
    },
    getTraderTradeHistory(authority, limit = 50) {
      return withDeadline(
        (async () =>
          (await api.trades().getTraderTradesHistory(authority, { limit })).data.map(normaliseTrade))(),
        timeoutMs,
        "trader trade history",
      );
    },
  };
}

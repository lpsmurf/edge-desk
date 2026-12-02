import { PHOENIX_PROGRAM_ADDRESS, PhoenixHttpClient } from "@ellipsis-labs/rise";
import { toNumber } from "./client.js";

/**
 * Trader discovery + fill history for the copy-trader leaderboard (spec 008).
 * Read-only, public endpoints, no keys.
 */

const DEFAULT_API_URL = "https://perp-api.phoenix.trade";
export const PUBLIC_RPC_URL = "https://api.mainnet-beta.solana.com";
const DEFAULT_SYMBOLS = ["SOL", "BTC", "ETH", "HYPE", "XRP", "DOGE", "SUI", "ZEC"];

/**
 * One executed fill for one trader, normalised from `getTraderTradesHistory`.
 *
 * Units (verified against live data): the API field `baseLotsDelta` is already in BASE UNITS
 * (e.g. 0.07 SILVER), despite the name. It is signed: positive = the trader bought.
 */
export interface Fill {
  /** ms since epoch */
  ts: number;
  symbol: string;
  /** From the sign of `baseLotsDelta`. */
  side: "buy" | "sell";
  /** Absolute filled size in base units (always > 0); direction lives in `side`. */
  baseQty: number;
  /** USD per base unit */
  priceUsd: number;
  /** USD, as reported: positive = cost paid, negative = rebate. May be 0 (zero-fee accounts). */
  feeUsd: number;
  /** USD realised on the closing part of this fill (0 when it only opens/increases). Sign: + profit. */
  realizedPnlUsd: number;
  /** `tradeType` is "liquidation" or "adl". */
  isLiquidation: boolean;
  /** `fillId` (unique per fill); falls back to signature:eventIndex. */
  tradeId: string;
  /** Position size after this fill, signed base units (+ long). Useful to seed FIFO. */
  positionAfter: number;
  maker: boolean;
}

export interface OpenPosition {
  symbol: string;
  side: "long" | "short";
  /** Absolute size in base units */
  baseQty: number;
  entryPriceUsd: number;
}

interface RawFill {
  marketSymbol: string;
  signature: string | null;
  fillId: string | null;
  timestamp: unknown;
  eventIndex: number;
  baseLotsAfter: unknown;
  baseLotsDelta: unknown;
  price: unknown;
  realizedPnl: unknown;
  fees: unknown;
  liquidity: "maker" | "taker";
  tradeType: string;
}

export function normaliseFill(raw: RawFill): Fill {
  const delta = toNumber(raw.baseLotsDelta, "fill.baseLotsDelta");
  return {
    ts: toNumber(raw.timestamp, "fill.timestamp"),
    symbol: raw.marketSymbol,
    side: delta >= 0 ? "buy" : "sell",
    baseQty: Math.abs(delta),
    priceUsd: toNumber(raw.price, "fill.price"),
    feeUsd: toNumber(raw.fees, "fill.fees"),
    realizedPnlUsd: toNumber(raw.realizedPnl, "fill.realizedPnl"),
    isLiquidation: raw.tradeType === "liquidation" || raw.tradeType === "adl",
    tradeId: raw.fillId ?? `${raw.signature ?? "nosig"}:${raw.eventIndex}`,
    positionAfter: toNumber(raw.baseLotsAfter, "fill.baseLotsAfter"),
    maker: raw.liquidity === "maker",
  };
}

// ---------------------------------------------------------------- retry

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function isRateLimited(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b429\b|rate.?limit|too many requests/i.test(msg);
}

/** Retry on 429 with exponential backoff (500ms, 1s, 2s ... capped 8s). */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: {
    retries?: number;
    baseMs?: number;
    sleep?: ((ms: number) => Promise<void>) | undefined;
    onRetry?: () => void;
  } = {},
): Promise<T> {
  const { retries = 6, baseMs = 500, sleep = sleepMs, onRetry } = opts;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= retries || !isRateLimited(err)) throw err;
      onRetry?.();
      await sleep(Math.min(baseMs * 2 ** attempt, 8000));
    }
  }
}

// ---------------------------------------------------------------- fills

/** The slice of the SDK that `getTraderFills` needs; fakeable in tests. */
export interface TradesApi {
  getTraderTradesHistory(
    authority: string,
    request?: { limit?: number; cursor?: string | undefined },
  ): Promise<{ data: RawFill[]; nextCursor: string | null; hasMore: boolean }>;
}

export interface FillsOptions {
  api?: TradesApi;
  pageSize?: number;
  /** Safety cap on pages (default 200). */
  maxPages?: number;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

/**
 * Pages `getTraderTradesHistory` (newest first, opaque cursor) until a fill is older than
 * `fromMs` or history ends. Returns fills with ts >= fromMs, newest first.
 */
export async function getTraderFills(
  authority: string,
  fromMs: number,
  options: FillsOptions = {},
): Promise<Fill[]> {
  const api = options.api ?? new PhoenixHttpClient({ apiUrl: DEFAULT_API_URL }).trades();
  const { pageSize = 100, maxPages = 200 } = options;
  const out: Fill[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    let res: Awaited<ReturnType<TradesApi["getTraderTradesHistory"]>>;
    try {
      res = await withRetry(() => api.getTraderTradesHistory(authority, { limit: pageSize, cursor }), {
        sleep: options.sleep,
      });
    } catch (err) {
      // Fee payers that are not Phoenix traders (relayers) answer 404 "User not found".
      if ((err as { status?: number }).status === 404) return out;
      throw err;
    }
    let reachedOld = false;
    for (const raw of res.data) {
      const fill = normaliseFill(raw);
      if (fill.ts < fromMs) {
        reachedOld = true;
        break;
      }
      out.push(fill);
    }
    if (reachedOld || !res.hasMore || !res.nextCursor) break;
    cursor = res.nextCursor;
  }
  return out;
}

// ---------------------------------------------------------------- positions

export interface SnapshotApi {
  getTraderStateSnapshot(authority: string): Promise<{
    snapshot: {
      subaccounts: {
        positions: {
          symbol: string;
          basePositionLots: string;
          basePositionUnits?: string;
          entryPriceUsd?: string;
        }[];
      }[];
    };
  }>;
  /** Used only when a position lacks `basePositionUnits`. */
  getMarkets?(): Promise<{ symbol: string; baseLotsDecimals: number }[]>;
}

/**
 * Open positions across all subaccounts. `basePositionLots` is in lots (1 lot = 10^-baseLotsDecimals
 * base units); `basePositionUnits` is preferred when present, otherwise converted with the market's
 * `baseLotsDecimals`. Zero-size rows are dropped.
 */
export async function getOpenPositions(
  authority: string,
  options: { api?: SnapshotApi } = {},
): Promise<OpenPosition[]> {
  let api = options.api;
  if (!api) {
    const http = new PhoenixHttpClient({ apiUrl: DEFAULT_API_URL });
    const traders = http.traders();
    const exchange = http.exchange();
    api = {
      getTraderStateSnapshot: (a) => traders.getTraderStateSnapshot(a),
      getMarkets: () => exchange.getMarkets(),
    };
  }
  const res = await withRetry(() => (api as SnapshotApi).getTraderStateSnapshot(authority));
  let decimals: Map<string, number> | undefined;
  const out: OpenPosition[] = [];
  for (const sub of res.snapshot.subaccounts) {
    for (const p of sub.positions) {
      let qty: number;
      if (p.basePositionUnits !== undefined) {
        qty = toNumber(p.basePositionUnits, "position.basePositionUnits");
      } else {
        const lots = toNumber(p.basePositionLots, "position.basePositionLots");
        if (lots === 0) continue;
        if (!decimals) {
          const markets = (await api.getMarkets?.()) ?? [];
          decimals = new Map(markets.map((m) => [m.symbol, m.baseLotsDecimals]));
        }
        const d = decimals.get(p.symbol);
        if (d === undefined) throw new Error(`phoenix: no baseLotsDecimals for ${p.symbol}`);
        qty = lots / 10 ** d;
      }
      if (qty === 0) continue;
      out.push({
        symbol: p.symbol,
        side: qty > 0 ? "long" : "short",
        baseQty: Math.abs(qty),
        entryPriceUsd: toNumber(p.entryPriceUsd, "position.entryPriceUsd"),
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------- discovery

export interface DiscoverOptions {
  rpcUrl: string;
  /** Default: the Phoenix perps program exported by the Rise SDK. */
  programId?: string;
  sinceMs: number;
  /** Max unique transaction signatures to inspect (default 3000). */
  maxSignatures?: number;
  /** Stop early once this many authorities are found. */
  maxAuthorities?: number;
  /** Markets whose public fills are sampled. */
  symbols?: string[];
  /** Time slices of [sinceMs, now] sampled per market (default 7). */
  windows?: number;
  /** Concurrent getTransaction calls (default 4, never above 4). */
  concurrency?: number;
  fetchFn?: typeof fetch;
  marketApi?: MarketFillsApi;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** Called after each inspected transaction (progress). */
  onProgress?: (scanned: number, authorities: number) => void;
  /** Called on every 429 retry (for counting rate-limit hits). */
  onRateLimit?: () => void;
}

export interface MarketFillsApi {
  getMarketFills(
    symbol: string,
    request?: { limit?: number; cursor?: string | undefined; startTime?: number; endTime?: number },
  ): Promise<{
    data: { transactionSignature: string; timestamp: number }[];
    nextCursor: string | null;
    hasMore: boolean;
  }>;
}

export interface DiscoverResult {
  authorities: string[];
  scannedSignatures: number;
  /** Time range (ms) of the sampled transactions. */
  fromMs: number;
  toMs: number;
  rateLimitHits: number;
  /** Transactions skipped after exhausting retries. */
  failedTransactions: number;
}

interface ParsedTx {
  blockTime?: number | null;
  transaction: {
    message: {
      accountKeys: { pubkey: string; signer: boolean }[];
      instructions: { programId: string }[];
    };
  };
  meta?: { err: unknown } | null;
}

/** First signer (fee payer = trader authority for Phoenix trades) of a successful tx touching the program. */
export function authorityFromTx(tx: ParsedTx | null | undefined, programId: string): string | null {
  if (!tx || tx.meta?.err) return null;
  const msg = tx.transaction.message;
  if (!msg.instructions.some((i) => i.programId === programId)) return null;
  return msg.accountKeys.find((k) => k.signer)?.pubkey ?? null;
}

/**
 * Discovers trader authorities active since `sinceMs`.
 *
 * Method: Phoenix's own `getMarketFills` lists the signatures of transactions that actually
 * produced fills (newest first) for a handful of liquid markets. That skips the cancels, refreshes
 * and failed transactions that dominate `getSignaturesForAddress(program)`, so every
 * `getTransaction` call (jsonParsed) is likely to yield a trader. The fee payer / first signer is
 * the authority. The result is a newest-first SAMPLE, not an exhaustive census.
 */
export async function discoverActiveTraders(options: DiscoverOptions): Promise<DiscoverResult> {
  const {
    rpcUrl,
    sinceMs,
    maxSignatures = 3000,
    maxAuthorities = Number.POSITIVE_INFINITY,
    symbols = DEFAULT_SYMBOLS,
    windows = 7,
    sleep = sleepMs,
  } = options;
  const programId = options.programId ?? PHOENIX_PROGRAM_ADDRESS;
  const concurrency = Math.min(Math.max(options.concurrency ?? 4, 1), 4);
  const fetchFn = options.fetchFn ?? fetch;
  const marketApi = options.marketApi ?? new PhoenixHttpClient({ apiUrl: DEFAULT_API_URL }).trades();
  let rateLimitHits = 0;
  const onRetry = () => {
    rateLimitHits++;
    options.onRateLimit?.();
  };

  let pauseUntil = 0;
  const sigTs = new Map<string, number>();
  const getTx = async (signature: string): Promise<ParsedTx | null> =>
    withRetry(
      async () => {
        const wait = pauseUntil - Date.now();
        if (wait > 0) await sleep(wait);
        const res = await fetchFn(rpcUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "getTransaction",
            params: [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 }],
          }),
        });
        if (res.status === 429) {
          // Shared pause so all workers back off together, not just the one that was told off.
          const retryAfter = Number(res.headers?.get?.("retry-after")) || 0;
          pauseUntil = Math.max(pauseUntil, Date.now() + Math.max(retryAfter * 1000, 1500));
          throw new Error("rpc: 429 too many requests");
        }
        if (!res.ok) throw new Error(`rpc: http ${res.status}`);
        const body = (await res.json()) as {
          result?: ParsedTx | null;
          error?: { code: number; message: string };
        };
        if (body.error) throw new Error(`rpc: ${body.error.code} ${body.error.message}`);
        return body.result ?? null;
      },
      { sleep, onRetry, retries: 8 },
    );

  // One page per (time window, symbol) cell, so the sample spans the whole period instead of only
  // the newest minutes (which are dominated by a few bots). Cells are interleaved before capping.
  const endTime = Date.now();
  const step = (endTime - sinceMs) / windows;
  const cells: string[][] = [];
  for (let w = 0; w < windows; w++) {
    for (const symbol of symbols) {
      const res = await withRetry(
        () =>
          marketApi.getMarketFills(symbol, {
            limit: 100,
            startTime: Math.floor(sinceMs + w * step),
            endTime: Math.ceil(sinceMs + (w + 1) * step),
          }),
        { sleep, onRetry },
      );
      cells.push(res.data.filter((f) => f.timestamp >= sinceMs).map((f) => f.transactionSignature));
      for (const f of res.data) if (f.timestamp >= sinceMs) sigTs.set(f.transactionSignature, f.timestamp);
    }
  }
  const sigs = new Set<string>();
  for (let i = 0; sigs.size < maxSignatures; i++) {
    let any = false;
    for (const cell of cells) {
      const sig = cell[i];
      if (sig === undefined) continue;
      any = true;
      if (sigs.size < maxSignatures) sigs.add(sig);
    }
    if (!any) break;
  }

  const queue = [...sigs];
  const found = new Set<string>();
  let scanned = 0;
  let failed = 0;
  let fromMs = Number.POSITIVE_INFINITY;
  let toMs = 0;
  let next = 0;
  const worker = async () => {
    while (found.size < maxAuthorities) {
      const i = next++;
      if (i >= queue.length) return;
      const sig = queue[i] as string;
      let tx: ParsedTx | null = null;
      try {
        tx = await getTx(sig);
      } catch {
        failed++; // still rate-limited after all retries: skip this tx, keep going
      }
      scanned++;
      options.onProgress?.(scanned, found.size);
      const ts = (tx?.blockTime ? tx.blockTime * 1000 : sigTs.get(sig)) ?? 0;
      if (ts) {
        fromMs = Math.min(fromMs, ts);
        toMs = Math.max(toMs, ts);
      }
      const authority = authorityFromTx(tx, programId);
      if (authority) found.add(authority);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));

  return {
    authorities: [...found],
    scannedSignatures: scanned,
    fromMs: Number.isFinite(fromMs) ? fromMs : sinceMs,
    toMs: toMs || sinceMs,
    rateLimitHits,
    failedTransactions: failed,
  };
}

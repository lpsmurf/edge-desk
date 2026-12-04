import { PHOENIX_PROGRAM_ADDRESS, PhoenixHttpClient } from "@ellipsis-labs/rise";
import { type Candle, normaliseCandle, toNumber } from "./client.js";

/**
 * Trader discovery + fill history for the copy-trader leaderboard (spec 008).
 * Read-only, public endpoints, no keys.
 */

const DEFAULT_API_URL = "https://perp-api.phoenix.trade";
export const PUBLIC_RPC_URL = "https://api.mainnet-beta.solana.com";
const DEFAULT_SYMBOLS = ["SOL", "BTC", "ETH", "HYPE", "XRP", "DOGE", "SUI", "ZEC"];

/*
 * Units check (live, 2026-12-03, two traders, full history, complete=true):
 * - Sum of signed `baseLotsDelta` per symbol equals the snapshot position (BTC -0.026 vs -0.026;
 *   BTC 0.0099 vs 0.0099) and the newest fill's `baseLotsAfter`; closed symbols sum to 0.
 *   So `baseLotsDelta` is already BASE UNITS, no lot conversion needed.
 * - Fee / notional: taker median 3.15 bps (n=1595), maker median 0.45 bps (n=620), i.e. `fees` is
 *   USD, not lots or bps. Market-maker rebates were not seen on these accounts.
 */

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

export interface FillsResult {
  /** Fills with ts >= fromMs, newest first, de-duplicated by tradeId. */
  fills: Fill[];
  /** True only when history provably reaches back to `fromMs` (an older fill was seen) or ends. */
  complete: boolean;
  /** ts of the oldest fill returned by the API (even if before fromMs); null when none. */
  oldestTs: number | null;
  pages: number;
}

/** A 404 that means "no such trader" (relayers / fee payers), as opposed to a broken route. */
function isUserNotFound(err: unknown): boolean {
  const e = err as { status?: number; message?: string; body?: { error?: unknown } };
  if (e.status !== 404) return false;
  const text = `${e.message ?? ""} ${typeof e.body?.error === "string" ? e.body.error : ""}`;
  return /user not found/i.test(text);
}

/**
 * Pages `getTraderTradesHistory` (newest first, opaque cursor) until a fill is older than
 * `fromMs` or history ends. `complete` is false when the page cap stopped the walk before that.
 * Throws on a repeated cursor, and on any 404 except a first-page "user not found" (= empty).
 */
export async function getTraderFills(
  authority: string,
  fromMs: number,
  options: FillsOptions = {},
): Promise<FillsResult> {
  const api = options.api ?? new PhoenixHttpClient({ apiUrl: DEFAULT_API_URL }).trades();
  const { pageSize = 100, maxPages = 200 } = options;
  const out: Fill[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let oldestTs: number | null = null;
  let pages = 0;
  for (let page = 0; page < maxPages; page++) {
    let res: Awaited<ReturnType<TradesApi["getTraderTradesHistory"]>>;
    try {
      res = await withRetry(() => api.getTraderTradesHistory(authority, { limit: pageSize, cursor }), {
        sleep: options.sleep,
      });
    } catch (err) {
      if (page === 0 && isUserNotFound(err)) return { fills: [], complete: true, oldestTs: null, pages: 0 };
      throw err;
    }
    pages++;
    let reachedOld = false;
    for (const raw of res.data) {
      const fill = normaliseFill(raw);
      oldestTs = oldestTs === null ? fill.ts : Math.min(oldestTs, fill.ts);
      if (fill.ts < fromMs) {
        reachedOld = true;
        break;
      }
      if (seenIds.has(fill.tradeId)) continue;
      seenIds.add(fill.tradeId);
      out.push(fill);
    }
    if (reachedOld || !res.hasMore || !res.nextCursor) return { fills: out, complete: true, oldestTs, pages };
    if (seenCursors.has(res.nextCursor))
      throw new Error(`phoenix: trade history cursor cycle for ${authority}`);
    seenCursors.add(res.nextCursor);
    cursor = res.nextCursor;
  }
  return { fills: out, complete: false, oldestTs, pages };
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
  /** Per RPC request deadline, body included (default 8000 ms). */
  requestTimeoutMs?: number;
  /** Overall deadline for the transaction-inspection phase (epoch ms); partial result when hit. */
  deadlineAt?: number;
  /** Verifies candidates against Phoenix trade history (default: the public API). */
  tradesApi?: TradesApi;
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
  /** Signers dropped because Phoenix history did not show the source transaction for them. */
  unverifiedCandidates: number;
  /** True when `deadlineAt` stopped the scan early. */
  timedOut: boolean;
}

interface ParsedTx {
  blockTime?: number | null;
  transaction: {
    message: {
      accountKeys: { pubkey: string; signer: boolean }[];
      instructions: { programId: string }[];
    };
  };
  meta?: {
    err: unknown;
    innerInstructions?: { instructions: { programId: string }[] }[];
  } | null;
}

/**
 * Candidate trader authorities of a successful tx that touches the program (top level or inner):
 * every signer, with the fee payer (first signer) LAST when other signers exist, because a
 * sponsored tx is paid by a relayer while the trader signs. Candidates are only guesses until
 * {@link verifyCandidate} confirms them against Phoenix's own trade history.
 */
export function candidatesFromTx(tx: ParsedTx | null | undefined, programId: string): string[] {
  if (!tx || tx.meta?.err) return [];
  const msg = tx.transaction.message;
  const touches =
    msg.instructions.some((i) => i.programId === programId) ||
    (tx.meta?.innerInstructions ?? []).some((g) => g.instructions.some((i) => i.programId === programId));
  if (!touches) return [];
  const signers = msg.accountKeys.filter((k) => k.signer).map((k) => k.pubkey);
  const [feePayer, ...others] = signers;
  if (feePayer === undefined) return [];
  return [...others, feePayer];
}

/**
 * True when `authority`'s Phoenix trade history contains a fill from transaction `signature`.
 * Walks newest-first until the signature is found, history passes `txTs`, or `maxPages` is hit.
 */
export async function verifyCandidate(
  authority: string,
  signature: string,
  txTs: number,
  api: TradesApi,
  options: { maxPages?: number; sleep?: ((ms: number) => Promise<void>) | undefined } = {},
): Promise<boolean> {
  const { maxPages = 5 } = options;
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    let res: Awaited<ReturnType<TradesApi["getTraderTradesHistory"]>>;
    try {
      res = await withRetry(() => api.getTraderTradesHistory(authority, { limit: 100, cursor }), {
        sleep: options.sleep,
      });
    } catch (err) {
      if (isUserNotFound(err)) return false;
      throw err;
    }
    if (res.data.some((r) => r.signature === signature)) return true;
    const oldest = res.data.length > 0 ? normaliseFill(res.data[res.data.length - 1] as RawFill).ts : null;
    if (oldest !== null && oldest < txTs) return false;
    if (!res.hasMore || !res.nextCursor) return false;
    cursor = res.nextCursor;
  }
  return false;
}

/** Retry-After as ms: delta-seconds or an HTTP-date; capped at 10 s; null when absent/invalid. */
export function parseRetryAfter(header: string | null | undefined, nowMs = Date.now()): number | null {
  if (!header) return null;
  const secs = Number(header);
  const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(header) - nowMs;
  if (!Number.isFinite(ms)) return null;
  return Math.min(Math.max(ms, 0), 10_000);
}

/**
 * Discovers trader authorities active since `sinceMs`.
 *
 * Authority: the fee payer is NOT assumed to be the trader (sponsored txs). Signers are candidates and
 * each is verified against `getTraderTradesHistory`; unverified ones are dropped.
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
    requestTimeoutMs = 8000,
    deadlineAt = Number.POSITIVE_INFINITY,
  } = options;
  const programId = options.programId ?? PHOENIX_PROGRAM_ADDRESS;
  const concurrency = Math.min(Math.max(options.concurrency ?? 4, 1), 4);
  const fetchFn = options.fetchFn ?? fetch;
  const phoenixTrades = new PhoenixHttpClient({ apiUrl: DEFAULT_API_URL }).trades();
  const marketApi = options.marketApi ?? phoenixTrades;
  const tradesApi = options.tradesApi ?? phoenixTrades;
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
        const ctl = new AbortController();
        const timer = setTimeout(
          () => ctl.abort(new Error("rpc: request deadline exceeded")),
          requestTimeoutMs,
        );
        try {
          const res = await fetchFn(rpcUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            signal: ctl.signal,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "getTransaction",
              params: [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 }],
            }),
          });
          if (res.status === 429) {
            // Shared pause so all workers back off together, not just the one that was told off.
            const retryAfter = parseRetryAfter(res.headers?.get?.("retry-after")) ?? 0;
            pauseUntil = Math.max(pauseUntil, Date.now() + Math.max(retryAfter, 1500));
            throw new Error("rpc: 429 too many requests");
          }
          if (!res.ok) throw new Error(`rpc: http ${res.status}`);
          const body = (await res.json()) as {
            result?: ParsedTx | null;
            error?: { code: number; message: string };
          };
          if (body.error) throw new Error(`rpc: ${body.error.code} ${body.error.message}`);
          return body.result ?? null;
        } finally {
          clearTimeout(timer);
        }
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
  const rejected = new Map<string, number>();
  let scanned = 0;
  let failed = 0;
  let timedOut = false;
  let fromMs = Number.POSITIVE_INFINITY;
  let toMs = 0;
  let next = 0;
  const worker = async () => {
    while (found.size < maxAuthorities) {
      if (Date.now() >= deadlineAt) {
        timedOut = true;
        return;
      }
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
      const ts = (tx?.blockTime ? tx.blockTime * 1000 : sigTs.get(sig)) ?? 0;
      if (ts) {
        fromMs = Math.min(fromMs, ts);
        toMs = Math.max(toMs, ts);
      }
      for (const candidate of candidatesFromTx(tx, programId)) {
        if (found.has(candidate) || (rejected.get(candidate) ?? 0) >= 2) continue;
        let ok = false;
        try {
          ok = await verifyCandidate(candidate, sig, ts || sinceMs, tradesApi, { sleep });
        } catch {
          /* verification could not run: treat as unverified */
        }
        if (ok) found.add(candidate);
        else rejected.set(candidate, (rejected.get(candidate) ?? 0) + 1);
      }
      options.onProgress?.(scanned, found.size);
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
    unverifiedCandidates: [...rejected.keys()].filter((c) => !found.has(c)).length,
    timedOut,
  };
}

// ---------------------------------------------------------------- candles

/** The slice of the SDK that `getCandlesRange` needs; fakeable in tests. */
export interface CandlesApi {
  getCandlesV2(
    symbol: string,
    params: { timeframe: "1m"; from: number; to: number; limit: number },
  ): Promise<{
    bars: { time: unknown; open: unknown; high: unknown; low: unknown; close: unknown; isFinal?: unknown }[];
  }>;
}

/**
 * 1-minute candles for `symbol` over [fromMs, toMs], oldest first. The API returns ascending bars
 * and caps a page (5000 verified), so this pages forward from the last bar's time.
 */
export async function getCandlesRange(
  symbol: string,
  fromMs: number,
  toMs: number,
  options: {
    api?: CandlesApi;
    pageSize?: number;
    maxPages?: number;
    sleep?: ((ms: number) => Promise<void>) | undefined;
  } = {},
): Promise<Candle[]> {
  const api =
    options.api ?? (new PhoenixHttpClient({ apiUrl: DEFAULT_API_URL }).candles() as unknown as CandlesApi);
  const { pageSize = 5000, maxPages = 20 } = options;
  const out: Candle[] = [];
  let from = fromMs;
  for (let page = 0; page < maxPages && from <= toMs; page++) {
    const res = await withRetry(
      () => api.getCandlesV2(symbol, { timeframe: "1m", from, to: toMs, limit: pageSize }),
      { sleep: options.sleep },
    );
    const bars = res.bars.map(normaliseCandle).filter((c) => c.t >= from);
    if (bars.length === 0) break;
    out.push(...bars);
    from = (bars[bars.length - 1] as Candle).t + 60_000;
    if (res.bars.length < pageSize) break;
  }
  return out;
}

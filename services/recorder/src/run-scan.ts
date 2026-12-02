// One scan as a library call: World markets + Phoenix reference → fair value → ideas.
// Read-only: no orders, no signing, no keys other than WORLD_API_KEY (live mode, from env).
// The CLI wrapper is scan.ts.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildIdeas,
  type DataMode,
  type EdgeParams,
  fairValueUpDown,
  type Idea,
  type Market,
  type Quote,
} from "@edge-desk/core";
import {
  type Candle,
  createPhoenixReader,
  type MarketSnapshot,
  type PhoenixReader,
} from "@edge-desk/venue-phoenix";
import {
  createWorldClient,
  type MarketList,
  normaliseEventsLenient,
  normaliseQuote,
  type WorldClient,
  type WorldEventsResponse,
  type WorldOrderbookResponse,
} from "@edge-desk/venue-world";

const ASSETS = ["BTC", "ETH", "SOL", "HYPE", "XRP"];
const WINDOWS = [15, 60];
export const SUPPORTED_SERIES = ASSETS.flatMap((a) => WINDOWS.map((w) => `WX${a}${w}M`));

export const PARAMS: EdgeParams = {
  platformFeeScale: 0, // we charge no integrator fee
  // protocolFeePerContract omitted by default: unconfirmed, shows as "unverified" in fees
  slippagePerContract: 0.005,
  minNetEdge: 0.02,
  minSecondsToExpiry: 180,
  twapSec: 60,
  bankroll: 1000,
  kellyFraction: 0.25,
  maxStake: 50,
  maxBankrollShare: 0.05,
};

/** Whole scan must finish within this unless the caller says otherwise. */
export const DEFAULT_DEADLINE_MS = 8_000;

// Plain path maths (not `new URL(literal, import.meta.url)`) so Next/Turbopack does not try to bundle the folder.
const FIXTURES_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../packages/venue-world/src/fixtures",
);
/** Fixture open prices further than this from the live mark are rescaled. */
const RESCALE_THRESHOLD = 0.02;
const RESCALE_OFFSET = 0.001;

export interface SeriesFailure {
  series: string;
  error: string;
}

export interface Coverage {
  series: string[];
  ok: string[];
  failed: SeriesFailure[];
  /** World markets dropped as unparseable across all series (each series' reason is in `errors`) */
  skippedMarkets: number;
}

/**
 * A non-fatal failure: a World market or order book, a Phoenix reference for one asset, or pricing one
 * market (fair value unavailable). Never rejects the scan.
 */
export interface SourceError {
  source: "world" | "phoenix" | "pricing";
  /** World series, for skipped-market reports */
  series?: string;
  asset?: string;
  error: string;
}

export interface Envelope {
  dataMode: DataMode;
  generatedAt: string;
  notes: string[];
  ideas: Idea[];
  coverage: Coverage;
  /** Reads that failed without failing the scan (Phoenix-less assets have no fair value) */
  errors: SourceError[];
}

export interface ScanOptions {
  fixtures?: boolean;
  series?: string[];
  /** World protocol fee, cash per contract, confirmed from a live /order quote. Omitted = unverified. */
  protocolFeePerContract?: number;
  /** Overall deadline for every venue read in this scan. Default 8000 ms. */
  deadlineMs?: number;
}

/** Injectable venue clients (tests); defaults are the real read-only clients. They get the scan's AbortSignal. */
export interface ScanDeps {
  world?: Pick<WorldClient, "listActiveMarkets" | "getOrderbook">;
  phoenix?: Pick<PhoenixReader, "getMarketSnapshot" | "getRecentCandles">;
}

/** Reason the scan's AbortSignal carries once `deadlineMs` has passed. */
export class ScanDeadlineError extends Error {
  constructor(readonly deadlineMs: number) {
    super(`scan deadline exceeded (${deadlineMs} ms)`);
    this.name = "ScanDeadlineError";
  }
}

/** Thrown when a scan produced no usable data (every World series failed). */
export class ScanError extends Error {
  constructor(
    message: string,
    readonly coverage: Coverage,
  ) {
    super(message);
    this.name = "ScanError";
  }
}

interface WorldData {
  markets: Market[];
  quotes: Quote[];
  /** ISO time the market list was read */
  marketsFetchedAt: string;
  notes: string[];
  failed: SeriesFailure[];
  skippedMarkets: number;
}

interface Reference {
  snapshot: MarketSnapshot;
  candles: Candle[];
}

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const readJson = <T>(name: string): T =>
  JSON.parse(readFileSync(/* turbopackIgnore: true */ join(FIXTURES_DIR, name), "utf8")) as T;
const warn = (msg: string) => process.stderr.write(`warn: ${msg}\n`);

/**
 * Rejects with the abort reason as soon as `signal` aborts. The clients cancel their own requests on
 * the same signal; this only guards against an injected client that ignores it.
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const reason = () => (signal.reason instanceof Error ? signal.reason : new Error("scan aborted"));
  if (signal.aborted) return Promise.reject(reason());
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(reason());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

const MAX_REASON = 160;
const short = (text: string) => (text.length > MAX_REASON ? `${text.slice(0, MAX_REASON - 1)}…` : text);

/**
 * Report a series' parse problems (constitution II, no hidden data loss): degraded markets one by one,
 * dropped markets as one entry with the count and the first reason. Returns the dropped count.
 */
function recordList(series: string, list: MarketList, errors: SourceError[]): number {
  for (const i of list.issues.filter((x) => !x.skipped)) {
    errors.push({ source: "world", ...(i.asset ? { asset: i.asset } : {}), error: i.error });
  }
  if (list.skipped > 0) {
    errors.push({
      source: "world",
      series,
      error: short(`${list.skipped} market(s) skipped as unparseable: ${list.skipReason ?? "unknown"}`),
    });
  }
  return list.skipped;
}

function loadFixtureWorld(series: string[], nowMs: number, errors: SourceError[]): WorldData {
  const notes = ["World data: FIXTURES (hand-built, not live); Phoenix data: LIVE"];
  const events = ["events-updown-open-price.json", "events-updown-no-open-price.json"].flatMap(
    (f) => readJson<WorldEventsResponse>(f).events,
  );
  let skippedMarkets = 0;
  const markets = series
    .flatMap((s) => {
      const list = normaliseEventsLenient(events.filter((e) => e.seriesTicker === s));
      skippedMarkets += recordList(s, list, errors);
      return list.markets;
    })
    .map((m) => {
      // Roll past fixture windows forward by whole windows so the demo has time left.
      const step = (m.windowMinutes ?? 60) * 60_000;
      let open = Date.parse(m.openTime);
      let close = Date.parse(m.closeTime);
      if (close > nowMs) return m;
      const k = Math.ceil((nowMs - close + 1) / step);
      open += k * step;
      close += k * step;
      notes.push(`${m.ticker}: fixture window rolled forward ${k}x${m.windowMinutes ?? 60}m`);
      return { ...m, openTime: new Date(open).toISOString(), closeTime: new Date(close).toISOString() };
    });
  const fetchedAt = new Date(nowMs).toISOString();
  const books = ["orderbook-both-sides.json", "orderbook-no-bids.json"].map((f) =>
    readJson<WorldOrderbookResponse>(f),
  );
  const quotes = books.flatMap((ob) =>
    [ob.yesMint, ob.noMint].map((mint) => normaliseQuote(ob, mint, fetchedAt)),
  );
  return { markets, quotes, marketsFetchedAt: fetchedAt, notes, failed: [], skippedMarkets };
}

async function loadLiveWorld(
  world: NonNullable<ScanDeps["world"]>,
  series: string[],
  signal: AbortSignal,
  errors: SourceError[],
): Promise<WorldData> {
  const notes = ["World data: LIVE; Phoenix data: LIVE"];
  const failed: SeriesFailure[] = [];
  let skippedMarkets = 0;
  const lists = await Promise.all(
    series.map(async (s) => {
      try {
        const list = await untilAborted(world.listActiveMarkets(s, { signal }), signal);
        skippedMarkets += recordList(s, list, errors);
        return list.markets;
      } catch (err) {
        warn(`World ${s}: ${errMsg(err)}`);
        failed.push({ series: s, error: errMsg(err) });
        return [] as Market[];
      }
    }),
  );
  const marketsFetchedAt = new Date().toISOString();
  const markets = lists.flat().filter((m) => m.status === "active");
  if (signal.aborted && markets.length > 0) {
    // No new phase after the deadline: these markets get no quotes.
    errors.push({
      source: "world",
      error: `orderbooks skipped for ${markets.length} markets: ${errMsg(signal.reason)}`,
    });
    return { markets, quotes: [], marketsFetchedAt, notes, failed, skippedMarkets };
  }
  const quotes = (
    await Promise.all(
      markets.map(async (m) => {
        try {
          const ob = await untilAborted(world.getOrderbook(m.ticker, { signal }), signal);
          const at = new Date().toISOString();
          return [ob.yesMint, ob.noMint].map((mint) => normaliseQuote(ob, mint, at));
        } catch (err) {
          warn(`World orderbook ${m.ticker}: ${errMsg(err)}`);
          errors.push({
            source: "world",
            ...(m.asset ? { asset: m.asset } : {}),
            error: `orderbook ${m.ticker}: ${errMsg(err)}`,
          });
          return [];
        }
      }),
    )
  ).flat();
  return { markets, quotes, marketsFetchedAt, notes, failed, skippedMarkets };
}

async function loadReferences(
  phoenix: NonNullable<ScanDeps["phoenix"]>,
  assets: string[],
  signal: AbortSignal,
  deadlineAt: number,
  errors: SourceError[],
): Promise<Map<string, Reference>> {
  const out = new Map<string, Reference>();
  if (signal.aborted) {
    // No new phase after the deadline.
    for (const asset of assets)
      errors.push({ source: "phoenix", asset, error: `skipped: ${errMsg(signal.reason)}` });
    return out;
  }
  await Promise.all(
    assets.map(async (asset) => {
      try {
        const [snapshot, candles] = await untilAborted(
          Promise.all([
            phoenix.getMarketSnapshot(asset, { signal, deadlineAt }),
            phoenix.getRecentCandles(asset, "1m", 120, { signal, deadlineAt }),
          ]),
          signal,
        );
        out.set(asset, { snapshot, candles });
      } catch (err) {
        warn(`Phoenix ${asset}: ${errMsg(err)}`);
        errors.push({ source: "phoenix", asset, error: errMsg(err) });
      }
    }),
  );
  return out;
}

/** Fixture open prices are invented; move them next to the live mark so the demo is sensible. */
function rescaleFixtureOpens(data: WorldData, refs: Map<string, Reference>): void {
  data.markets = data.markets.map((m) => {
    const ref = m.asset ? refs.get(m.asset) : undefined;
    if (!ref || m.openPriceUsd === null) return m;
    const mark = ref.snapshot.markPrice;
    if (Math.abs(m.openPriceUsd / mark - 1) <= RESCALE_THRESHOLD) return m;
    // Keep the fixture book's direction: YES mid above 0.5 → open below the mark.
    const yes = data.quotes.find((q) => q.mint === m.outcomes[0]?.mint);
    const mid = yes?.bid != null && yes.ask != null ? (yes.bid + yes.ask) / 2 : 0.5;
    const sign = mid >= 0.5 ? -1 : 1;
    const open = mark * (1 + sign * RESCALE_OFFSET);
    data.notes.push(
      `${m.ticker}: FIXTURE OPEN RESCALED ${m.openPriceUsd.toFixed(2)} -> ${open.toFixed(2)} ` +
        `(live Phoenix mark ${mark.toFixed(2)} ${sign < 0 ? "-" : "+"}${RESCALE_OFFSET * 100}%)`,
    );
    return { ...m, openPriceUsd: open };
  });
}

/** Coverage of a scan; throws ScanError when every requested series failed. */
export function scanCoverage(series: string[], failed: SeriesFailure[], skippedMarkets = 0): Coverage {
  const coverage: Coverage = {
    series,
    ok: series.filter((s) => !failed.some((f) => f.series === s)),
    failed,
    skippedMarkets,
  };
  if (series.length > 0 && coverage.ok.length === 0) {
    throw new ScanError(
      `all ${series.length} World series failed: ${failed.map((f) => `${f.series}: ${f.error}`).join("; ")}`,
      coverage,
    );
  }
  return coverage;
}

/**
 * One scan → envelope. Throws ScanError if every World series failed. Per-market World parse and order
 * book failures, per-asset Phoenix failures and per-market pricing failures land in `errors` instead.
 * After `deadlineMs` every in-flight request is aborted (cancelled, not abandoned) and no new phase starts.
 */
export async function runScan(opts: ScanOptions = {}, deps: ScanDeps = {}): Promise<Envelope> {
  const fixtures = opts.fixtures ?? false;
  const series = opts.series && opts.series.length > 0 ? opts.series : SUPPORTED_SERIES;
  const deadlineMs = opts.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const params: EdgeParams =
    opts.protocolFeePerContract === undefined
      ? PARAMS
      : { ...PARAMS, protocolFeePerContract: opts.protocolFeePerContract };
  const errors: SourceError[] = [];
  const controller = new AbortController();
  const deadlineAt = Date.now() + deadlineMs;
  const timer = setTimeout(() => controller.abort(new ScanDeadlineError(deadlineMs)), deadlineMs);
  timer.unref?.();
  const { signal } = controller;

  try {
    const world = fixtures
      ? loadFixtureWorld(series, Date.now(), errors)
      : await loadLiveWorld(deps.world ?? createWorldClient(), series, signal, errors);
    const coverage = scanCoverage(series, world.failed, world.skippedMarkets);
    const assets = [...new Set(world.markets.flatMap((m) => (m.asset ? [m.asset] : [])))];
    const refs = await loadReferences(
      deps.phoenix ?? createPhoenixReader(),
      assets,
      signal,
      deadlineAt,
      errors,
    );
    if (fixtures) rescaleFixtureOpens(world, refs);

    const dataMode: DataMode = fixtures ? "fixture" : "live";
    const nowMs = Date.now();
    const ideas = world.markets
      .flatMap((market) => {
        const ref = market.asset ? refs.get(market.asset) : undefined;
        // One market's bad numbers never reject the scan: it loses its fair value (or its ideas) instead.
        let fairValue: ReturnType<typeof fairValueUpDown> = null;
        if (ref) {
          try {
            fairValue = fairValueUpDown({
              market,
              phoenixSnapshot: ref.snapshot,
              candles1m: ref.candles,
              nowMs,
              twapSec: params.twapSec ?? 60,
              marketFetchedAt: world.marketsFetchedAt,
            });
          } catch (err) {
            errors.push(pricingError(market, `fair value ${market.ticker}: ${errMsg(err)}`));
          }
        }
        try {
          return buildIdeas({
            market,
            quotes: world.quotes,
            fairValue,
            params: { ...params, dataMode },
            nowMs,
          });
        } catch (err) {
          errors.push(pricingError(market, `ideas ${market.ticker}: ${errMsg(err)}`));
          return [];
        }
      })
      // Highest net edge first; ideas without a net edge (no ask / no reference) last.
      .sort((a, b) => (b.netEdge ?? Number.NEGATIVE_INFINITY) - (a.netEdge ?? Number.NEGATIVE_INFINITY));

    return {
      dataMode,
      generatedAt: new Date(nowMs).toISOString(),
      notes: world.notes,
      ideas,
      coverage,
      errors,
    };
  } finally {
    clearTimeout(timer);
  }
}

function pricingError(market: Market, error: string): SourceError {
  return { source: "pricing", ...(market.asset ? { asset: market.asset } : {}), error };
}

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
  normaliseEvent,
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
}

/** A non-fatal read failure: a World order book or a Phoenix reference for one asset. */
export interface SourceError {
  source: "world" | "phoenix";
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

/** Injectable venue clients (tests); defaults are the real read-only clients. */
export interface ScanDeps {
  world?: Pick<WorldClient, "listActiveMarkets" | "getOrderbook">;
  phoenix?: Pick<PhoenixReader, "getMarketSnapshot" | "getRecentCandles">;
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
}

interface Reference {
  snapshot: MarketSnapshot;
  candles: Candle[];
}

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const readJson = <T>(name: string): T =>
  JSON.parse(readFileSync(/* turbopackIgnore: true */ join(FIXTURES_DIR, name), "utf8")) as T;
const warn = (msg: string) => process.stderr.write(`warn: ${msg}\n`);

/** Rejects once the scan's overall deadline has passed; the timer is cleared when `promise` settles. */
function beforeDeadline<T>(promise: Promise<T>, deadlineAt: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label}: scan deadline exceeded`)),
      Math.max(0, deadlineAt - Date.now()),
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function loadFixtureWorld(series: string[], nowMs: number): WorldData {
  const notes = ["World data: FIXTURES (hand-built, not live); Phoenix data: LIVE"];
  const events = ["events-updown-open-price.json", "events-updown-no-open-price.json"].flatMap(
    (f) => readJson<WorldEventsResponse>(f).events,
  );
  const markets = events
    .flatMap(normaliseEvent)
    .filter((m) => series.includes(m.seriesTicker))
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
  return { markets, quotes, marketsFetchedAt: fetchedAt, notes, failed: [] };
}

async function loadLiveWorld(
  world: NonNullable<ScanDeps["world"]>,
  series: string[],
  deadlineAt: number,
  errors: SourceError[],
): Promise<WorldData> {
  const notes = ["World data: LIVE; Phoenix data: LIVE"];
  const failed: SeriesFailure[] = [];
  const lists = await Promise.all(
    series.map((s) =>
      beforeDeadline(world.listActiveMarkets(s), deadlineAt, `World ${s}`).catch((err: unknown) => {
        warn(`World ${s}: ${errMsg(err)}`);
        failed.push({ series: s, error: errMsg(err) });
        return [] as Market[];
      }),
    ),
  );
  const marketsFetchedAt = new Date().toISOString();
  const markets = lists.flat().filter((m) => m.status === "active");
  const quotes = (
    await Promise.all(
      markets.map(async (m) => {
        try {
          const ob = await beforeDeadline(
            world.getOrderbook(m.ticker),
            deadlineAt,
            `World orderbook ${m.ticker}`,
          );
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
  return { markets, quotes, marketsFetchedAt, notes, failed };
}

async function loadReferences(
  phoenix: NonNullable<ScanDeps["phoenix"]>,
  assets: string[],
  deadlineAt: number,
  errors: SourceError[],
): Promise<Map<string, Reference>> {
  const out = new Map<string, Reference>();
  await Promise.all(
    assets.map(async (asset) => {
      try {
        const [snapshot, candles] = await beforeDeadline(
          Promise.all([phoenix.getMarketSnapshot(asset), phoenix.getRecentCandles(asset, "1m", 120)]),
          deadlineAt,
          `Phoenix ${asset}`,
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
export function scanCoverage(series: string[], failed: SeriesFailure[]): Coverage {
  const coverage: Coverage = {
    series,
    ok: series.filter((s) => !failed.some((f) => f.series === s)),
    failed,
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
 * One scan → envelope. Throws ScanError if every World series failed; per-asset Phoenix and per-market
 * order book failures (including deadline overruns) land in `errors` instead.
 */
export async function runScan(opts: ScanOptions = {}, deps: ScanDeps = {}): Promise<Envelope> {
  const fixtures = opts.fixtures ?? false;
  const series = opts.series && opts.series.length > 0 ? opts.series : SUPPORTED_SERIES;
  const deadlineAt = Date.now() + (opts.deadlineMs ?? DEFAULT_DEADLINE_MS);
  const params: EdgeParams =
    opts.protocolFeePerContract === undefined
      ? PARAMS
      : { ...PARAMS, protocolFeePerContract: opts.protocolFeePerContract };
  const errors: SourceError[] = [];

  const world = fixtures
    ? loadFixtureWorld(series, Date.now())
    : await loadLiveWorld(deps.world ?? createWorldClient(), series, deadlineAt, errors);
  const coverage = scanCoverage(series, world.failed);
  const assets = [...new Set(world.markets.flatMap((m) => (m.asset ? [m.asset] : [])))];
  const refs = await loadReferences(deps.phoenix ?? createPhoenixReader(), assets, deadlineAt, errors);
  if (fixtures) rescaleFixtureOpens(world, refs);

  const dataMode: DataMode = fixtures ? "fixture" : "live";
  const nowMs = Date.now();
  const ideas = world.markets
    .flatMap((market) => {
      const ref = market.asset ? refs.get(market.asset) : undefined;
      const fairValue = ref
        ? fairValueUpDown({
            market,
            phoenixSnapshot: ref.snapshot,
            candles1m: ref.candles,
            nowMs,
            twapSec: params.twapSec ?? 60,
            marketFetchedAt: world.marketsFetchedAt,
          })
        : null;
      return buildIdeas({
        market,
        quotes: world.quotes,
        fairValue,
        params: { ...params, dataMode },
        nowMs,
      });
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
}

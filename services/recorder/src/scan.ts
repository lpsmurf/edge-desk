// One scan: World markets + Phoenix reference → fair value → ideas.
// Run: pnpm --filter @edge-desk/recorder scan [--fixtures] [--series WXBTC60M,WXBTC15M] [--json]
// Read-only: no orders, no signing, no keys other than WORLD_API_KEY (live mode, from env).
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  buildIdeas,
  type DataMode,
  type EdgeParams,
  fairValueUpDown,
  type Idea,
  type Market,
  type Quote,
} from "@edge-desk/core";
import { type Candle, createPhoenixReader, type MarketSnapshot } from "@edge-desk/venue-phoenix";
import {
  createWorldClient,
  normaliseEvent,
  normaliseQuote,
  type WorldEventsResponse,
  type WorldOrderbookResponse,
} from "@edge-desk/venue-world";
import { envelopeErrors } from "./schema.js";

const ASSETS = ["BTC", "ETH", "SOL", "HYPE", "XRP"];
const WINDOWS = [15, 60];
export const SUPPORTED_SERIES = ASSETS.flatMap((a) => WINDOWS.map((w) => `WX${a}${w}M`));

const PARAMS: EdgeParams = {
  platformFeeScale: 0, // we charge no integrator fee
  // protocolFeePerContract omitted: unconfirmed, shows as "unverified" in fees
  slippagePerContract: 0.005,
  minNetEdge: 0.02,
  minSecondsToExpiry: 180,
  twapSec: 60,
  bankroll: 1000,
  kellyFraction: 0.25,
  maxStake: 50,
  maxBankrollShare: 0.05,
};

const FIXTURES = new URL("../../../packages/venue-world/src/fixtures/", import.meta.url);
/** Fixture open prices further than this from the live mark are rescaled. */
const RESCALE_THRESHOLD = 0.02;
const RESCALE_OFFSET = 0.001;

interface WorldData {
  markets: Market[];
  quotes: Quote[];
  /** ISO time the market list was read */
  marketsFetchedAt: string;
  notes: string[];
}

interface Reference {
  snapshot: MarketSnapshot;
  candles: Candle[];
}

const readJson = <T>(name: string): T => JSON.parse(readFileSync(new URL(name, FIXTURES), "utf8")) as T;
const warn = (msg: string) => process.stderr.write(`warn: ${msg}\n`);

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
  return { markets, quotes, marketsFetchedAt: fetchedAt, notes };
}

async function loadLiveWorld(series: string[]): Promise<WorldData> {
  const world = createWorldClient();
  const notes = ["World data: LIVE; Phoenix data: LIVE"];
  const lists = await Promise.all(
    series.map((s) =>
      world.listActiveMarkets(s).catch((err: unknown) => {
        warn(`World ${s}: ${err instanceof Error ? err.message : String(err)}`);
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
          const ob = await world.getOrderbook(m.ticker);
          const at = new Date().toISOString();
          return [ob.yesMint, ob.noMint].map((mint) => normaliseQuote(ob, mint, at));
        } catch (err) {
          warn(`World orderbook ${m.ticker}: ${err instanceof Error ? err.message : String(err)}`);
          return [];
        }
      }),
    )
  ).flat();
  return { markets, quotes, marketsFetchedAt, notes };
}

async function loadReferences(assets: string[]): Promise<Map<string, Reference>> {
  const phoenix = createPhoenixReader();
  const out = new Map<string, Reference>();
  await Promise.all(
    assets.map(async (asset) => {
      try {
        const [snapshot, candles] = await Promise.all([
          phoenix.getMarketSnapshot(asset),
          phoenix.getRecentCandles(asset, "1m", 120),
        ]);
        out.set(asset, { snapshot, candles });
      } catch (err) {
        warn(`Phoenix ${asset}: ${err instanceof Error ? err.message : String(err)}`);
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

const num = (x: number | null, digits = 3) => (x === null ? "-" : x.toFixed(digits));

function ageSec(idea: Idea, source: string, nowMs: number): string {
  // Live inputs only: static ones (open price) never go stale, so their age is not shown.
  const times = idea.inputs
    .filter((i) => i.source === source && !i.static)
    .map((i) => Date.parse(i.fetchedAt));
  if (times.length === 0) return "-";
  return `${((nowMs - Math.min(...times)) / 1000).toFixed(1)}s`;
}

function printTable(ideas: Idea[], nowMs: number, notes: string[]): void {
  for (const n of notes) console.log(`# ${n}`);
  console.log(
    `# fees: World protocol fee unverified (0 used), platform fee scale ${PARAMS.platformFeeScale}, ` +
      `slippage ${PARAMS.slippagePerContract}/contract; min net edge ${PARAMS.minNetEdge}; scanned ${new Date(nowMs).toISOString()}`,
  );
  const header = [
    "ticker",
    "out",
    "ask",
    "fair",
    "gross",
    "fees",
    "net",
    "stake",
    "reason",
    "phx age",
    "world age",
  ];
  const rows = ideas.map((i) => [
    i.marketTicker,
    i.outcome,
    num(i.price),
    num(i.fairProbability),
    num(i.grossEdge),
    num(i.fees.total),
    num(i.netEdge),
    i.suggestedStakeCash.toFixed(2),
    i.reason,
    ageSec(i, "phoenix", nowMs),
    ageSec(i, "world", nowMs),
  ]);
  const widths = header.map((h, c) => Math.max(h.length, ...rows.map((r) => (r[c] ?? "").length)));
  const fmt = (r: string[]) => r.map((v, c) => v.padEnd(widths[c] ?? 0)).join("  ");
  console.log(fmt(header));
  for (const r of rows) console.log(fmt(r));
  if (ideas.length === 0) console.log("(no markets)");
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      fixtures: { type: "boolean", default: false },
      series: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const series = values.series
    ? values.series
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : SUPPORTED_SERIES;

  const world = values.fixtures ? loadFixtureWorld(series, Date.now()) : await loadLiveWorld(series);
  const assets = [...new Set(world.markets.flatMap((m) => (m.asset ? [m.asset] : [])))];
  const refs = await loadReferences(assets);
  if (values.fixtures) rescaleFixtureOpens(world, refs);

  const dataMode: DataMode = values.fixtures ? "fixture" : "live";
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
            twapSec: PARAMS.twapSec ?? 60,
            marketFetchedAt: world.marketsFetchedAt,
          })
        : null;
      return buildIdeas({
        market,
        quotes: world.quotes,
        fairValue,
        params: { ...PARAMS, dataMode },
        nowMs,
      });
    })
    // Highest net edge first; ideas without a net edge (no ask / no reference) last.
    .sort((a, b) => (b.netEdge ?? Number.NEGATIVE_INFINITY) - (a.netEdge ?? Number.NEGATIVE_INFINITY));

  if (values.json) {
    const envelope = { dataMode, generatedAt: new Date(nowMs).toISOString(), notes: world.notes, ideas };
    const errors = envelopeErrors(JSON.parse(JSON.stringify(envelope)));
    if (errors.length > 0) {
      process.stderr.write(`schema: ${errors.join("; ")}\n`);
      return 1;
    }
    console.log(JSON.stringify(envelope, null, 2));
  } else {
    printTable(ideas, nowMs, world.notes);
  }
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`scan failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);

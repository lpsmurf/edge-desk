import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  bhQValues,
  type HorizonScore,
  type PriceAt,
  type SignalDirection,
  type SignalEvent,
  scoreSignalType,
} from "@edge-desk/core";
import { type Candle, normaliseCandle, withDeadline } from "@edge-desk/venue-phoenix";
import { PhoenixHttpClient } from "@ellipsis-labs/rise";
import { type AltfinsSignal, parseSignals } from "./parse.js";

const HOUR_MS = 3_600_000;
const HORIZONS: { label: string; ms: number }[] = [
  { label: "1h", ms: HOUR_MS },
  { label: "4h", ms: 4 * HOUR_MS },
  { label: "24h", ms: 24 * HOUR_MS },
];
export const DEFAULT_SIGNALS_PATH = `${homedir()}/dev/projects/altfins-bots/user_data/data/altfins_signals/signals.jsonl`;
const SEED = 20260902;
const SIMS = 2000;
export const BH_Q = 0.1;
const SOURCE = "altFINS signals (local snapshot) + Phoenix 1h candles";

export interface CardHorizon extends HorizonScore {
  horizon: string;
}

export interface Card {
  /** Phoenix symbol, or "ALL" for the pooled-by-signalKey view */
  asset: string;
  signalKey: string;
  signalName: string;
  direction: SignalDirection | "MIXED";
  count: number;
  horizons: CardHorizon[];
}

export interface CardsOutput {
  generatedAt: string;
  period: { from: string; to: string };
  source: string;
  method: {
    entry: string;
    declustered: string;
    sims: number;
    bhQ: number;
    cardsTested: Record<string, number>;
    cardsSurviving: Record<string, number>;
    pooledTested: Record<string, number>;
    pooledSurviving: Record<string, number>;
    controls: string;
    tails: string;
    caveat: string;
  };
  excluded: {
    badLines: number;
    unmatchedSymbols: string[];
    unmatchedSignals: number;
    candleFetchFailed: string[];
    /** Signals with no usable price at entry or exit, summed per horizon over the per-asset cards */
    missingPrice: Record<string, number>;
  };
  cards: Card[];
  pooled: Card[];
}

/**
 * Price of an asset at time t = OPEN of the first 1h candle that starts at or after t. Entry is
 * therefore never before the signal (no lookahead), at most 1h after it. The exit at t + horizon
 * uses the same rule; horizons are whole hours, so the exit is the open of the candle starting
 * at entry + horizon.
 */
export function makePriceAt(candlesBySymbol: Map<string, Candle[]>): PriceAt {
  const index = new Map<string, Map<number, number>>();
  for (const [sym, candles] of candlesBySymbol) {
    const m = new Map<number, number>();
    for (const c of candles) if (c.o > 0) m.set(c.t, c.o);
    index.set(sym, m);
  }
  return (symbol, tMs) => index.get(symbol)?.get(Math.ceil(tMs / HOUR_MS) * HOUR_MS) ?? null;
}

function directionOf(events: SignalEvent[]): Card["direction"] {
  const first = events[0]?.direction;
  return events.every((e) => e.direction === first) && first ? first : "MIXED";
}

function buildCard(
  asset: string,
  signalKey: string,
  signalName: string,
  events: SignalEvent[],
  priceAt: PriceAt,
): Card {
  const scores = scoreSignalType({
    events,
    priceAt,
    horizonsMs: HORIZONS.map((h) => h.ms),
    seed: SEED,
    sims: SIMS,
  });
  return {
    asset,
    signalKey,
    signalName,
    direction: directionOf(events),
    count: events.length,
    horizons: scores.map((s, i) => ({ horizon: HORIZONS[i]?.label ?? "", ...s })),
  };
}

export interface BuildInput {
  signals: AltfinsSignal[];
  badLines: number;
  /** Phoenix symbols that exist */
  phoenixSymbols: Set<string>;
  candlesBySymbol: Map<string, Candle[]>;
  candleFetchFailed?: string[];
  generatedAt: string;
}

/** Pure: everything after I/O. Same inputs, same output. */
export function buildCards(input: BuildInput): CardsOutput {
  const matched = input.signals.filter((s) => input.phoenixSymbols.has(s.symbol));
  const unmatched = input.signals.filter((s) => !input.phoenixSymbols.has(s.symbol));
  const failed = new Set(input.candleFetchFailed ?? []);
  const usable = matched.filter((s) => !failed.has(s.symbol));
  const times = usable.map((s) => s.tsMs);
  const periodStartMs = times.length ? Math.min(...times) : 0;
  const periodEndMs = times.length ? Math.max(...times) : 1;
  const priceAt = makePriceAt(input.candlesBySymbol);

  const toEvent = (s: AltfinsSignal): SignalEvent => ({
    symbol: s.symbol,
    tsMs: s.tsMs,
    direction: s.direction,
  });
  const names = new Map<string, string>();
  const byGroup = new Map<string, SignalEvent[]>();
  const byKey = new Map<string, SignalEvent[]>();
  for (const s of usable) {
    names.set(s.signalKey, s.signalName);
    const g = `${s.symbol}\u0000${s.signalKey}\u0000${s.direction}`;
    byGroup.set(g, [...(byGroup.get(g) ?? []), toEvent(s)]);
    const kd = `${s.signalKey}\u0000${s.direction}`;
    byKey.set(kd, [...(byKey.get(kd) ?? []), toEvent(s)]);
  }

  const cards: Card[] = [];
  for (const [g, events] of byGroup) {
    const [asset = "", key = ""] = g.split("\u0000");
    cards.push(buildCard(asset, key, names.get(key) ?? key, events, priceAt));
  }
  const pooled: Card[] = [];
  for (const [kd, events] of byKey) {
    const key = kd.split("\u0000")[0] ?? "";
    pooled.push(buildCard("ALL", key, names.get(key) ?? key, events, priceAt));
  }
  const tested: Record<string, number> = {};
  const surviving: Record<string, number> = {};
  const survivingPooled: Record<string, number> = {};
  const testedPooled: Record<string, number> = {};
  for (const h of HORIZONS) {
    [tested[h.label], surviving[h.label]] = applyBh(cards, h.label);
    [testedPooled[h.label], survivingPooled[h.label]] = applyBh(pooled, h.label);
  }
  const by4h = (a: Card, b: Card) =>
    surv4h(b) - surv4h(a) || (minP4h(a) ?? 2) - (minP4h(b) ?? 2) || b.count - a.count;
  cards.sort(by4h);
  pooled.sort(by4h);

  const missingPrice: Record<string, number> = {};
  for (const h of HORIZONS) missingPrice[h.label] = 0;
  for (const c of cards)
    for (const h of c.horizons) missingPrice[h.horizon] = (missingPrice[h.horizon] ?? 0) + h.skipped;

  return {
    generatedAt: input.generatedAt,
    period: { from: new Date(periodStartMs).toISOString(), to: new Date(periodEndMs).toISOString() },
    source: SOURCE,
    method: {
      entry:
        "open of the first 1h candle starting at or after the signal; exit at the open one horizon later",
      declustered:
        "per asset x signalKey x direction x horizon, on executable entry times (next 1h open): an event whose entry is before the previous kept entry + horizon is dropped",
      sims: SIMS,
      bhQ: BH_Q,
      cardsTested: tested,
      cardsSurviving: surviving,
      pooledTested: testedPooled,
      pooledSurviving: survivingPooled,
      controls:
        "synchronized circular time shift: one random shift per simulation applied to all events of the group together (asset, direction, horizon kept), wrapped within the group's own window [first entry, last entry + horizon], entries snapped to hour opens",
      tails: "the beat and worse tails are corrected as two separate Benjamini-Hochberg families (each at q)",
      caveat: "In-sample: one ~5-week period. Surviving Benjamini-Hochberg is not a forecast.",
    },
    excluded: {
      badLines: input.badLines,
      unmatchedSymbols: [...new Set(unmatched.map((s) => s.symbol))].sort(),
      unmatchedSignals: unmatched.length,
      candleFetchFailed: [...failed].sort(),
      missingPrice,
    },
    cards,
    pooled,
  };
}

function minP4h(c: Card): number | null {
  const h = c.horizons.find((x) => x.horizon === "4h");
  return h?.pBeat == null || h.pWorse == null ? null : Math.min(h.pBeat, h.pWorse);
}

/** 1 if the 4h verdict survived BH (either tail), else 0. */
function surv4h(c: Card): number {
  const v = c.horizons.find((x) => x.horizon === "4h")?.verdict;
  return v === "beat-random" || v === "worse-than-random" ? 1 : 0;
}

/**
 * Benjamini-Hochberg across all cards that have p-values at this horizon, separately for each
 * tail (beat / worse), and sets the final verdicts. Returns [cards tested, cards surviving].
 */
function applyBh(cards: Card[], label: string): [number, number] {
  const hs = cards
    .map((c) => c.horizons.find((h) => h.horizon === label))
    .filter((h): h is CardHorizon => h !== undefined && h.pBeat !== null && h.pWorse !== null);
  const qb = bhQValues(hs.map((h) => h.pBeat as number));
  const qw = bhQValues(hs.map((h) => h.pWorse as number));
  let surviving = 0;
  hs.forEach((h, i) => {
    h.qBeat = qb[i] ?? null;
    h.qWorse = qw[i] ?? null;
    if ((qb[i] ?? 1) <= BH_Q) {
      h.verdict = "beat-random";
      surviving++;
    } else if ((qw[i] ?? 1) <= BH_Q) {
      h.verdict = "worse-than-random";
      surviving++;
    } else h.verdict = "no-better-than-random";
  });
  return [hs.length, surviving];
}

const pr = (x: number | null) => (x === null ? "-" : `${(x * 100).toFixed(2)}%`);

const num = (x: number | null, d = 4) => (x === null ? "-" : x.toFixed(d));

/** Compact table, one row per card, sorted as given (by 4h p). n = kept/raw after de-clustering. */
export function formatTable(cards: Card[], top: number): string {
  const head =
    "asset    signal                                        dir      n(4h)  1h net   4h net  4h p     4h q     24h net  verdict(4h)";
  const rows = cards.slice(0, top).map((c) => {
    const h = (l: string) => c.horizons.find((x) => x.horizon === l);
    const h4 = h("4h");
    const worse = h4?.verdict === "worse-than-random";
    return [
      c.asset.padEnd(8),
      c.signalName.slice(0, 44).padEnd(44),
      c.direction.slice(0, 5).padEnd(5),
      `${h4?.n ?? 0}/${h4?.nRaw ?? 0}`.padStart(8),
      pr(h("1h")?.meanNet ?? null).padStart(7),
      pr(h4?.meanNet ?? null).padStart(8),
      num((worse ? h4?.pWorse : h4?.pBeat) ?? null).padStart(7),
      num((worse ? h4?.qWorse : h4?.qBeat) ?? null).padStart(7),
      pr(h("24h")?.meanNet ?? null).padStart(8),
      h4?.verdict ?? "-",
    ].join(" ");
  });
  return [head, ...rows].join("\n");
}

const API_URL = "https://perp-api.phoenix.trade";
const PAGE_LIMIT = 10_000;
const MAX_PAGES = 50;
const TIMEOUT_MS = 20_000;

/** Page through 1h candles [fromMs, toMs) with the cursor API. Throws on a stuck cursor. */
async function fetchCandles(
  api: PhoenixHttpClient,
  symbol: string,
  fromMs: number,
  toMs: number,
): Promise<Candle[]> {
  const byTime = new Map<number, Candle>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await withDeadline(
      api
        .candles()
        .getCandlesV2(
          symbol,
          cursor
            ? { cursor }
            : { timeframe: "1h", from: fromMs, to: toMs, limit: PAGE_LIMIT, includePartial: true },
        ),
      TIMEOUT_MS,
      `candles ${symbol}`,
    );
    for (const raw of res.bars) {
      const c = normaliseCandle(raw);
      byTime.set(c.t, c);
    }
    if (!res.page.hasMore) return [...byTime.values()].sort((a, b) => a.t - b.t);
    const next = res.page.nextCursor;
    if (!next || next === cursor) throw new Error(`candles ${symbol}: bad paging cursor`);
    cursor = next;
  }
  throw new Error(`candles ${symbol}: more than ${MAX_PAGES} pages`);
}

async function main(): Promise<void> {
  const json = process.argv.includes("--json");
  const topArg = process.argv.indexOf("--top");
  const top = topArg >= 0 ? Number(process.argv[topArg + 1]) : 30;
  const path = process.env.ALTFINS_SIGNALS ?? DEFAULT_SIGNALS_PATH;
  const { signals, badLines } = parseSignals(await readFile(path, "utf8"));

  const api = new PhoenixHttpClient({ apiUrl: API_URL });
  const markets = await withDeadline(api.markets().getMarkets(), TIMEOUT_MS, "markets");
  const phoenixSymbols = new Set(markets.map((m) => m.symbol));
  const matched = signals.filter((s) => phoenixSymbols.has(s.symbol));
  const assets = [...new Set(matched.map((s) => s.symbol))].sort();
  const minTs = Math.min(...matched.map((s) => s.tsMs));
  const maxTs = Math.max(...matched.map((s) => s.tsMs));
  const fromMs = Math.floor(minTs / HOUR_MS) * HOUR_MS;
  // +24h exit horizon, +2h so the exit's containing candle is included
  const toMs = Math.min(Date.now() + HOUR_MS, maxTs + 26 * HOUR_MS);

  const candlesBySymbol = new Map<string, Candle[]>();
  const failed: string[] = [];
  const queue = [...assets];
  await Promise.all(
    Array.from({ length: 2 }, async () => {
      for (let a = queue.shift(); a !== undefined; a = queue.shift()) {
        try {
          try {
            candlesBySymbol.set(a, await fetchCandles(api, a, fromMs, toMs));
          } catch {
            // one retry after a pause (rate limits)
            await new Promise((r) => setTimeout(r, 3000));
            candlesBySymbol.set(a, await fetchCandles(api, a, fromMs, toMs));
          }
        } catch (err) {
          console.error(`candle fetch failed for ${a}: ${(err as Error).message}`);
          failed.push(a);
        }
      }
    }),
  );

  const out = buildCards({
    signals,
    badLines,
    phoenixSymbols,
    candlesBySymbol,
    candleFetchFailed: failed,
    generatedAt: new Date().toISOString(),
  });
  if (json) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  console.log(`${out.source}\nperiod ${out.period.from} .. ${out.period.to}   generated ${out.generatedAt}`);
  console.log(
    `excluded: ${out.excluded.badLines} bad lines; ${out.excluded.unmatchedSignals} signals on ${out.excluded.unmatchedSymbols.length} symbols not on Phoenix (${out.excluded.unmatchedSymbols.join(",")}); fetch failed: ${out.excluded.candleFetchFailed.join(",") || "none"}; missing price (1h/4h/24h): ${HORIZONS.map((h) => out.excluded.missingPrice[h.label]).join("/")}`,
  );
  const m = out.method;
  const per = (r: Record<string, number>) => HORIZONS.map((h) => `${h.label}=${r[h.label]}`).join(" ");
  console.log(`entry: ${m.entry}\nde-clustered: ${m.declustered}`);
  console.log(
    `cards tested per horizon (n>=30 after de-clustering): ${per(m.cardsTested)}; BH q=${m.bhQ}; surviving: ${per(m.cardsSurviving)}; sims ${m.sims}`,
  );
  console.log(`pooled views tested: ${per(m.pooledTested)}; surviving: ${per(m.pooledSurviving)}`);
  console.log(`controls: ${m.controls}\n${m.tails}`);
  console.log(`CAVEAT: ${m.caveat}`);
  console.log(
    `\nPer asset x signal x direction (top ${top} of ${out.cards.length} survivors first, then by 4h p; net of 2x0.035% taker fee; p/q one-sided for the tail named by the verdict (worse rows show the worse tail))`,
  );
  console.log(formatTable(out.cards, top));
  console.log(`\nPooled across assets, by signal (top ${top} of ${out.pooled.length})`);
  console.log(formatTable(out.pooled, top));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

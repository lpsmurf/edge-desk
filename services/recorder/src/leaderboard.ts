// CLI: copy-trader leaderboard (spec 008). Active Phoenix traders -> round trips -> skill score.
// Run: pnpm --filter @edge-desk/recorder leaderboard [--days 14] [--min-trades 15] [--sims 1000] [--json]
//        [--out <path>] (default <repo>/data/leaderboard.json; the web app reads this file)
// Read-only, public data only. No keys other than an optional SOLANA_RPC_URL (never printed in full).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  buildRoundTrips,
  type Fill as CoreFill,
  PHOENIX_TAKER_FEE,
  type SkillScore,
  type SkillVerdict,
  scoreTrader,
} from "@edge-desk/core";
import {
  discoverActiveTraders,
  type FillsResult,
  getCandlesRange,
  getOpenPositions,
  getTraderFills,
  PUBLIC_RPC_URL,
  type Fill as VenueFill,
} from "@edge-desk/venue-phoenix";
import { leaderboardPath, tradersCachePath } from "./paths.js";

export const CAVEAT = "direction held fixed; tests entry timing, not market direction";
const FILL_PAGE = 100;
export const MAX_FILL_PAGES = 30;
const CACHE_TTL_MS = 6 * 3_600_000;

/** Venue fill (signed-delta world) -> core fill. Fees are clamped to >= 0 (rebates count as free). */
export function toCoreFill(f: VenueFill): CoreFill {
  return {
    ts: f.ts,
    symbol: f.symbol,
    side: f.side,
    baseQty: Math.abs(f.baseQty),
    priceUsd: f.priceUsd,
    feeUsd: Math.max(0, f.feeUsd),
    isLiquidation: f.isLiquidation,
    tradeId: f.tradeId,
  };
}

export interface Row {
  authority: string;
  trips: number;
  eligibleTrips: number;
  /** Trips that closed inventory opened before the window (unknown entry): not scored. */
  boundaryExcluded: number;
  netPnlUsd: number;
  winRate: number | null;
  percentile: number | null;
  verdict: SkillVerdict | "error" | "history-too-long";
  openPositions: number;
  capped: boolean;
  /** Share of fills with maker=true, by notional; null with no fills. */
  makerShare: number | null;
  /** makerShare >= MAKER_HEAVY_SHARE: the random-taker control is unfair, so not ranked. */
  makerHeavy: boolean;
  /** Median fee / notional of the trader's taker fills; null when too few (default fee used). */
  takerFeeRate: number | null;
  /** Taker fee (bps) the random-entry control was charged: max(measured median, published rate). */
  controlFeeBps: number;
  error?: string;
}

/** The JSON written by `--out` / `--json` and served by the web app's /api/leaderboard. */
export interface LeaderboardFile {
  generatedAt: string;
  parameters: { days: number; minTrades: number; sims: number; seed: number; maxTraders: number };
  period: { from: string; to: string; days: number };
  discovered: number;
  /** Maker-heavy traders: listed but not ranked (a random-taker control is unfair to them). */
  marketMakers: Row[];
  historyTooLong: string[];
  scored: number;
  rpcHost: string | null;
  sims: number;
  seed: number;
  minTrades: number;
  caveat: string;
  rows: Row[];
}

export const MAKER_HEAVY_SHARE = 0.5;
const MIN_TAKER_FILLS_FOR_FEE = 5;

/** Maker share by notional, and median taker fee rate (null with < MIN_TAKER_FILLS_FOR_FEE usable fills). */
export function fillStats(fills: readonly VenueFill[]): {
  makerShare: number | null;
  takerFeeRate: number | null;
} {
  let total = 0;
  let maker = 0;
  const rates: number[] = [];
  for (const f of fills) {
    const n = Math.abs(f.baseQty) * f.priceUsd;
    if (!(n > 0)) continue;
    total += n;
    if (f.maker) maker += n;
    else rates.push(Math.max(0, f.feeUsd) / n);
  }
  rates.sort((a, b) => a - b);
  const mid = rates.length >> 1;
  const median =
    rates.length % 2 ? (rates[mid] as number) : ((rates[mid - 1] as number) + (rates[mid] as number)) / 2;
  return {
    makerShare: total > 0 ? maker / total : null,
    takerFeeRate: rates.length >= MIN_TAKER_FILLS_FOR_FEE ? median : null,
  };
}

const VERDICT_RANK: Record<Row["verdict"], number> = {
  "likely-skill": 0,
  "maybe-skill": 1,
  "cant-tell": 2,
  "likely-luck": 3,
  "insufficient-data": 4,
  "not-enough-trades": 5,
  error: 6,
  "history-too-long": 7,
};

/** Verdict rank first, then percentile (high first), then net PnL. Does not mutate the input. */
export function sortRows(rows: readonly Row[]): Row[] {
  return [...rows].sort(
    (a, b) =>
      VERDICT_RANK[a.verdict] - VERDICT_RANK[b.verdict] ||
      (b.percentile ?? -1) - (a.percentile ?? -1) ||
      b.netPnlUsd - a.netPnlUsd,
  );
}

export const shortAuthority = (a: string) => (a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);

const QTY_EPS = 1e-9;
const signedQty = (f: VenueFill) => (f.side === "buy" ? f.baseQty : -f.baseQty);

/**
 * Venue fills -> core fills that start from a verified flat position, per symbol.
 * The window only has fills from fromMs on, so inventory held before the first in-window fill
 * (positionAfter − signed qty != 0) is unknown: fills are dropped until the position is flat
 * again, and the trip that closed the pre-window inventory is counted in `boundaryExcluded`.
 * A fill that flips through zero keeps only its opening remainder (fee pro rata).
 */
export function windowedCoreFills(fills: readonly VenueFill[]): {
  fills: CoreFill[];
  boundaryExcluded: number;
} {
  // Input is newest first; reverse, then stable-sort ascending so equal-ts fills keep their order.
  const sorted = [...fills].reverse().sort((a, b) => a.ts - b.ts);
  const out: CoreFill[] = [];
  const verified = new Set<string>();
  const seen = new Set<string>();
  let boundaryExcluded = 0;
  for (const f of sorted) {
    if (!seen.has(f.symbol)) {
      seen.add(f.symbol);
      const before = f.positionAfter - signedQty(f);
      if (Math.abs(before) <= QTY_EPS * Math.max(1, f.baseQty)) verified.add(f.symbol);
    }
    if (verified.has(f.symbol)) {
      out.push(toCoreFill(f));
      continue;
    }
    // Still inside pre-window inventory: wait for the position to reach or cross zero.
    const before = f.positionAfter - signedQty(f);
    const tol = QTY_EPS * Math.max(1, f.baseQty);
    const after = f.positionAfter;
    const flat = Math.abs(after) <= tol;
    const crossed = !flat && Math.sign(after) !== Math.sign(before);
    if (!flat && !crossed) continue;
    boundaryExcluded++;
    verified.add(f.symbol);
    if (crossed) {
      const qty = Math.abs(after);
      const c = toCoreFill(f);
      out.push({ ...c, baseQty: qty, feeUsd: c.feeUsd * Math.min(1, qty / f.baseQty) });
    }
  }
  return { fills: out, boundaryExcluded };
}

/**
 * priceAt = open of the 1-minute candle whose open time is ts rounded up to the minute boundary;
 * null if that exact candle is missing (a gap must not borrow a later price).
 */
export function makePriceAt(candles: Map<string, { t: number; o: number }[]>) {
  return (symbol: string, ts: number): number | null => {
    const bars = candles.get(symbol);
    if (!bars || bars.length === 0) return null;
    let lo = 0;
    let hi = bars.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((bars[mid] as { t: number }).t < ts) lo = mid + 1;
      else hi = mid;
    }
    const bar = bars[lo];
    return bar && bar.t === Math.ceil(ts / 60_000) * 60_000 ? bar.o : null;
  };
}

/** Runs `fn` over items with at most `n` in flight. */
export async function pool<T>(items: readonly T[], n: number, fn: (item: T, i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i] as T, i);
      }
    }),
  );
}

export interface ScoreDeps {
  fills: (authority: string, fromMs: number) => Promise<FillsResult>;
  openCount: (authority: string) => Promise<number>;
  priceAt: (symbol: string, ts: number) => number | null;
}

/** Scores one trader; never throws, a failure becomes a row with `error`. */
export async function scoreOne(
  authority: string,
  deps: ScoreDeps,
  p: { fromMs: number; toMs: number; sims: number; seed: number; minTrades: number },
): Promise<Row> {
  try {
    const { fills: venueFills, complete } = await deps.fills(authority, p.fromMs);
    const capped = !complete;
    if (capped) {
      // Fills before the page cap are missing, so FIFO round trips would be wrong: do not rank.
      return {
        authority,
        trips: 0,
        eligibleTrips: 0,
        boundaryExcluded: 0,
        netPnlUsd: 0,
        winRate: null,
        percentile: null,
        verdict: "history-too-long",
        openPositions: 0,
        capped: true,
        makerShare: null,
        makerHeavy: false,
        takerFeeRate: null,
        controlFeeBps: PHOENIX_TAKER_FEE * 1e4,
      };
    }
    const { makerShare, takerFeeRate } = fillStats(venueFills);
    const controlFee = Math.max(takerFeeRate ?? 0, PHOENIX_TAKER_FEE);
    const { fills: coreFills, boundaryExcluded } = windowedCoreFills(venueFills);
    const { trips, open } = buildRoundTrips(coreFills);
    const s: SkillScore = scoreTrader({
      trips,
      priceAt: deps.priceAt,
      periodStartMs: p.fromMs,
      periodEndMs: p.toMs,
      sims: p.sims,
      seed: p.seed,
      minTrips: p.minTrades,
      takerFee: controlFee,
    });
    let openPositions = open.length;
    try {
      openPositions = await deps.openCount(authority);
    } catch {
      /* snapshot is display-only; keep the count from fills */
    }
    return {
      authority,
      trips: s.trips,
      eligibleTrips: s.eligibleTrips,
      boundaryExcluded,
      netPnlUsd: s.allTripsNet,
      winRate: s.winRate,
      percentile: s.percentile,
      verdict: s.verdict,
      openPositions,
      capped,
      makerShare,
      makerHeavy: makerShare !== null && makerShare >= MAKER_HEAVY_SHARE,
      takerFeeRate,
      controlFeeBps: controlFee * 1e4,
    };
  } catch (err) {
    return {
      authority,
      trips: 0,
      eligibleTrips: 0,
      boundaryExcluded: 0,
      netPnlUsd: 0,
      winRate: null,
      percentile: null,
      verdict: "error",
      openPositions: 0,
      capped: false,
      makerShare: null,
      makerHeavy: false,
      takerFeeRate: null,
      controlFeeBps: PHOENIX_TAKER_FEE * 1e4,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function formatTable(rows: (Omit<Row, "verdict"> & { verdict: string })[]): string {
  const head = [
    "authority",
    "trips",
    "elig",
    "net PnL $",
    "win%",
    "pctile",
    "verdict",
    "maker%",
    "fee bps",
    "ctrl bps",
    "open",
  ];
  const body = rows.map((r) => [
    shortAuthority(r.authority),
    String(r.trips),
    String(r.eligibleTrips),
    r.netPnlUsd.toFixed(2),
    r.winRate === null ? "-" : `${(r.winRate * 100).toFixed(0)}%`,
    r.percentile === null ? "-" : r.percentile.toFixed(2),
    r.verdict === "error"
      ? `error: ${r.error?.slice(0, 40)}`
      : r.capped
        ? `${r.verdict} (capped)`
        : r.verdict,
    r.makerShare === null ? "-" : `${(r.makerShare * 100).toFixed(0)}%`,
    r.takerFeeRate === null ? "default" : (r.takerFeeRate * 1e4).toFixed(2),
    r.controlFeeBps.toFixed(2),
    String(r.openPositions),
  ]);
  const w = head.map((h, i) => Math.max(h.length, ...body.map((b) => (b[i] as string).length)));
  const line = (c: string[]) => c.map((x, i) => x.padEnd(w[i] as number)).join("  ");
  return [line(head), ...body.map(line)].join("\n");
}

const rpcHost = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return "invalid-url";
  }
};

function parseAuthorities(spec: string): string[] {
  const text = existsSync(spec) ? readFileSync(spec, "utf8") : spec;
  try {
    const j = JSON.parse(text) as { authorities?: unknown };
    if (Array.isArray(j.authorities))
      return [...new Set(j.authorities.filter((x): x is string => typeof x === "string"))];
  } catch {
    /* plain list */
  }
  return [...new Set(text.split(/[\s,]+/).filter((x) => x.length > 0))];
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      days: { type: "string", default: "14" },
      "min-trades": { type: "string", default: "15" },
      sims: { type: "string", default: "1000" },
      seed: { type: "string", default: "1" },
      "max-traders": { type: "string", default: "50" },
      authorities: { type: "string" },
      cache: { type: "string", default: tradersCachePath() },
      out: { type: "string", default: leaderboardPath() },
      json: { type: "boolean", default: false },
    },
  });
  const days = Number(values.days);
  const minTrades = Number(values["min-trades"]);
  const sims = Number(values.sims);
  const seed = Number(values.seed);
  const maxTraders = Number(values["max-traders"]);
  for (const [k, v] of Object.entries({ days, minTrades, sims, seed, maxTraders })) {
    if (!Number.isFinite(v) || v <= 0) throw new Error(`--${k} must be a positive number`);
  }
  const log = (m: string) => console.error(m);
  const toMs = Date.now();
  const fromMs = toMs - days * 86_400_000;

  const rpcUrl = process.env.SOLANA_RPC_URL || PUBLIC_RPC_URL;
  const usingPublic = rpcUrl === PUBLIC_RPC_URL;
  let authorities: string[];
  let discovered: number;
  if (values.authorities) {
    authorities = parseAuthorities(values.authorities);
    discovered = authorities.length;
  } else {
    const cachePath = values.cache as string;
    let cached: { savedAt: number; days: number; authorities: string[] } | null = null;
    if (existsSync(cachePath)) {
      try {
        cached = JSON.parse(readFileSync(cachePath, "utf8"));
      } catch {
        cached = null;
      }
    }
    if (cached && Date.now() - cached.savedAt < CACHE_TTL_MS && cached.days >= days) {
      log(`using ${cached.authorities.length} cached traders (${cachePath})`);
      authorities = cached.authorities;
    } else {
      if (usingPublic) {
        log("warning: using the public Solana RPC (slow, ~0.6 tx/s); set SOLANA_RPC_URL for speed");
      }
      const res = await discoverActiveTraders({
        rpcUrl,
        sinceMs: fromMs,
        maxAuthorities: maxTraders,
        onProgress: (n, a) => {
          if (n % 25 === 0) log(`discovery: ${n} transactions, ${a} traders`);
        },
      });
      authorities = res.authorities;
      log(
        `discovery: ${res.scannedSignatures} tx, ${res.rateLimitHits} rate-limit retries, ${res.failedTransactions} failed`,
      );
      mkdirSync(dirname(cachePath), { recursive: true });
      writeFileSync(cachePath, `${JSON.stringify({ savedAt: Date.now(), days, authorities }, null, 2)}\n`);
    }
    discovered = authorities.length;
  }
  authorities = authorities.slice(0, maxTraders);

  // Fills first (concurrency 2), so only symbols that were traded need candles.
  const fillsBy = new Map<string, FillsResult>();
  const errors = new Map<string, string>();
  await pool(authorities, 2, async (a, i) => {
    try {
      fillsBy.set(a, await getTraderFills(a, fromMs, { pageSize: FILL_PAGE, maxPages: MAX_FILL_PAGES }));
    } catch (err) {
      errors.set(a, err instanceof Error ? err.message : String(err));
    }
    log(
      `fills ${i + 1}/${authorities.length} ${shortAuthority(a)}: ${fillsBy.get(a)?.fills.length ?? "error"}`,
    );
  });
  const symbols = [...new Set([...fillsBy.values()].flatMap((r) => r.fills).map((f) => f.symbol))];
  const candles = new Map<string, { t: number; o: number }[]>();
  await pool(symbols, 2, async (sym) => {
    try {
      const bars = await getCandlesRange(sym, fromMs, toMs);
      candles.set(
        sym,
        bars.map((c) => ({ t: c.t, o: c.o })),
      );
      log(`candles ${sym}: ${bars.length}`);
    } catch (err) {
      log(`candles ${sym} failed: ${err instanceof Error ? err.message : err}`);
    }
  });
  const priceAt = makePriceAt(candles);

  const rows: Row[] = [];
  await pool(authorities, 2, async (a) => {
    const err = errors.get(a);
    if (err !== undefined) {
      rows.push({
        ...(await scoreOne(
          a,
          { fills: () => Promise.reject(new Error(err)), openCount: async () => 0, priceAt },
          { fromMs, toMs, sims, seed, minTrades },
        )),
      });
      return;
    }
    rows.push(
      await scoreOne(
        a,
        {
          fills: async () => fillsBy.get(a) as FillsResult,
          openCount: async (x) => (await getOpenPositions(x)).length,
          priceAt,
        },
        { fromMs, toMs, sims, seed, minTrades },
      ),
    );
  });
  const sorted = sortRows(rows.filter((r) => r.verdict !== "history-too-long" && !r.makerHeavy));
  const makers = rows.filter((r) => r.makerHeavy);
  const tooLong = rows.filter((r) => r.verdict === "history-too-long");

  const header = {
    generatedAt: new Date(toMs).toISOString(),
    parameters: { days, minTrades, sims, seed, maxTraders },
    period: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), days },
    discovered,
    marketMakers: makers,
    historyTooLong: tooLong.map((r) => r.authority),
    scored: sorted.filter((r) => r.verdict !== "error").length,
    rpcHost: values.authorities ? null : rpcHost(rpcUrl),
    sims,
    seed,
    minTrades,
    caveat: CAVEAT,
  };
  const file: LeaderboardFile = { ...header, rows: sorted };
  const outPath = values.out as string;
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(file, null, 2)}\n`);
  log(`wrote ${outPath}`);
  if (values.json) {
    console.log(JSON.stringify(file, null, 2));
    return;
  }
  console.log(`# period ${header.period.from} .. ${header.period.to} (${days}d)`);
  console.log(
    `# traders discovered ${discovered}, scored ${header.scored}; rpc ${header.rpcHost ?? "n/a (authorities given)"}`,
  );
  console.log(`# sims ${sims}, seed ${seed}, min trades ${minTrades}`);
  console.log(`# caveat: ${CAVEAT}`);
  console.log(formatTable(sorted));
  if (makers.length > 0) {
    console.log("# maker-heavy, n/a (market maker), not ranked:");
    console.log(formatTable(makers.map((r) => ({ ...r, verdict: "n/a (market maker)" }))));
  }
  if (tooLong.length > 0) {
    console.log(
      `# history too long to verify (not ranked): ${tooLong.map((r) => shortAuthority(r.authority)).join(", ")}`,
    );
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

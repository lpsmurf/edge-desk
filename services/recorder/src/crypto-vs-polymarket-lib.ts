// Offline scoring for `crypto-vs-polymarket`: World vs Polymarket on the same crypto Up/Down windows.
// Pure: the CLI fetches, this file only aligns and scores, so tests run on synthetic data.

export interface WorldRow {
  ts: number;
  bid: number | null;
  ask: number | null;
}

export interface PairedMarket {
  asset: string;
  ticker: string;
  openTs: number;
  closeTs: number;
  /** World's own settlement (the outcome every score uses). */
  yesWon: boolean;
  /** Polymarket's settlement of the same window; null if not resolved there. */
  pmUpWon: boolean | null;
  pmVolumeUsd: number | null;
  worldYes: WorldRow[];
  worldNo: WorldRow[];
  /** Polymarket "Up" price history (0..1). */
  pm: { t: number; p: number }[];
}

export interface Pair {
  ticker: string;
  asset: string;
  ts: number;
  worldMid: number;
  worldBid: number;
  worldAsk: number;
  worldNoAsk: number | null;
  pm: number;
  yes: 0 | 1;
}

/** Rows inside the final TWAP minute are left out: neither venue is tradeable then in a useful way. */
const TWAP_S = 60;

/** World rows with a two-sided YES quote, each paired with the latest Polymarket point at most `maxLagS` older. */
export function pairRows(m: PairedMarket, maxLagS: number): Pair[] {
  const out: Pair[] = [];
  const pm = [...m.pm].sort((a, b) => a.t - b.t);
  const noAt = new Map(m.worldNo.map((r) => [r.ts, r.ask]));
  let j = -1;
  for (const r of [...m.worldYes].sort((a, b) => a.ts - b.ts)) {
    if (r.bid === null || r.ask === null || r.ts >= m.closeTs - TWAP_S || r.ts < m.openTs) continue;
    while (j + 1 < pm.length && (pm[j + 1] as { t: number }).t <= r.ts) j++;
    const p = pm[j];
    if (!p || r.ts - p.t > maxLagS) continue;
    out.push({
      ticker: m.ticker,
      asset: m.asset,
      ts: r.ts,
      worldMid: (r.bid + r.ask) / 2,
      worldBid: r.bid,
      worldAsk: r.ask,
      worldNoAsk: noAt.get(r.ts) ?? null,
      pm: p.p,
      yes: m.yesWon ? 1 : 0,
    });
  }
  return out;
}

const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export interface EdgeResult {
  threshold: number;
  trades: number;
  wins: number;
  /** Total profit in USD per 1-contract trade, at World's ask, settled at World's outcome, no fee. */
  pnlPerContract: number;
  meanPnl: number | null;
  /** Standard error of the mean PnL (trades are one per market, so close to independent). */
  stdErr: number | null;
  /** Average price paid. */
  avgEntry: number | null;
}

/**
 * Follow Polymarket on World: at the first row of a market where Polymarket's Up price is at least
 * `threshold` above World's YES ask, buy one YES at the ask; where it is at least `threshold` below
 * World's YES bid, buy one NO at World's NO ask (or 1 - YES bid if no NO quote). One trade per market.
 */
export function followPolymarket(pairsByMarket: Map<string, Pair[]>, threshold: number): EdgeResult {
  const pnls: number[] = [];
  const entries: number[] = [];
  let wins = 0;
  for (const pairs of pairsByMarket.values()) {
    for (const x of pairs) {
      let pnl: number | null = null;
      let entry = 0;
      if (x.pm - x.worldAsk >= threshold) {
        entry = x.worldAsk;
        pnl = x.yes - entry;
      } else if (x.worldBid - x.pm >= threshold) {
        entry = x.worldNoAsk ?? 1 - x.worldBid;
        pnl = 1 - x.yes - entry;
      }
      if (pnl !== null) {
        pnls.push(pnl);
        entries.push(entry);
        if (pnl > 0) wins++;
        break;
      }
    }
  }
  const m = mean(pnls);
  const sd =
    m === null || pnls.length < 2
      ? null
      : Math.sqrt(pnls.reduce((a, p) => a + (p - m) ** 2, 0) / (pnls.length - 1)) / Math.sqrt(pnls.length);
  return {
    threshold,
    trades: pnls.length,
    wins,
    pnlPerContract: pnls.reduce((a, b) => a + b, 0),
    meanPnl: m,
    stdErr: sd,
    avgEntry: mean(entries),
  };
}

export interface VenueScore {
  markets: number;
  rows: number;
  brierWorld: number | null;
  brierPolymarket: number | null;
  /** Mean |World mid - Polymarket|. */
  meanAbsGap: number | null;
  /** Share of rows where Polymarket's price sits outside World's bid/ask. */
  outsideWorldQuote: number | null;
  /** Markets the two venues settled differently (should be ~0: same Chainlink rule). */
  settlementMismatches: number;
  pmVolumeUsd: number;
}

export function scoreVenues(markets: PairedMarket[], pairs: Pair[]): VenueScore {
  const b = (f: (x: Pair) => number) => mean(pairs.map((x) => (f(x) - x.yes) ** 2));
  return {
    markets: new Set(pairs.map((p) => p.ticker)).size,
    rows: pairs.length,
    brierWorld: b((x) => x.worldMid),
    brierPolymarket: b((x) => x.pm),
    meanAbsGap: mean(pairs.map((x) => Math.abs(x.worldMid - x.pm))),
    outsideWorldQuote: mean(pairs.map((x) => (x.pm > x.worldAsk || x.pm < x.worldBid ? 1 : 0))),
    settlementMismatches: markets.filter((m) => m.pmUpWon !== null && m.pmUpWon !== m.yesWon).length,
    pmVolumeUsd: markets.reduce((a, m) => a + (m.pmVolumeUsd ?? 0), 0),
  };
}

export const THRESHOLDS = [0.02, 0.05, 0.1] as const;

export interface CryptoReport {
  interval: string;
  days: number;
  generatedAt: string;
  note: string;
  overall: VenueScore & { follow: EdgeResult[] };
  byAsset: Record<string, VenueScore & { follow: EdgeResult[] }>;
  missing: { noPolymarket: number; noWorldRows: number; fetchErrors: number; noPairs: number };
}

export function buildReport(
  markets: PairedMarket[],
  opts: { interval: string; days: number; maxLagS: number; nowIso: string },
  missing: { noPolymarket: number; noWorldRows: number; fetchErrors: number },
): CryptoReport {
  const byMarket = new Map<string, Pair[]>();
  let noPairs = 0;
  for (const m of markets) {
    const p = pairRows(m, opts.maxLagS);
    if (p.length === 0) noPairs++;
    else byMarket.set(m.ticker, p);
  }
  const section = (ms: PairedMarket[]) => {
    const sub = new Map([...byMarket].filter(([t]) => ms.some((m) => m.ticker === t)));
    return {
      ...scoreVenues(ms, [...sub.values()].flat()),
      follow: THRESHOLDS.map((t) => followPolymarket(sub, t)),
    };
  };
  const assets = [...new Set(markets.map((m) => m.asset))].sort();
  return {
    interval: opts.interval,
    days: opts.days,
    generatedAt: opts.nowIso,
    note: "Prices read live from World (REST) and Polymarket (public CLOB/Gamma); only these aggregates are kept. Outcome = World's settlement. Follow trades buy at World's quoted ask, one per market, no World fee (configured 0), 1 contract.",
    overall: section(markets),
    byAsset: Object.fromEntries(assets.map((a) => [a, section(markets.filter((m) => m.asset === a))])),
    missing: { ...missing, noPairs },
  };
}

// Paper market maker on recorded World quotes (spec 017 T003). A simulation, not a trading tool: nothing
// here places, signs or submits an order (FR-002). No network, no clock: same files, same report.
import { type Candle1m, DEFAULT_QUOTE_PARAMS, type QuoteParams, suggestQuotes } from "@edge-desk/core";
import { candleIndex, modelAt, twapSecOf, type WorldMarketFile } from "./world-calibration-lib.js";

export type FillRule = "cross" | "volume";

export const FILL_RULE_LABELS: Record<FillRule, string> = {
  cross: "cross only (conservative)",
  volume: "volume share (assumption)",
};

export const FILL_RULE_NOTES: Record<FillRule, string> = {
  cross:
    "Our YES bid fills its size when World's YES ask at the NEXT recorded row is <= our bid; our YES ask fills when World's YES bid at the next row is >= our ask; fill at our price. These fills are adverse by construction: they only happen when World's price moved through ours.",
  volume:
    "Assumption, not observed: the market's recorded total volume is spread evenly over its rows, half buy side, half sell side. When our price is strictly better than World's quote on that side at the same row, we take min(our size, that row's share), whole contracts (World trades whole contracts only); fill at our price. No individual trades were recorded.",
};

/** One recorded 5-minute row with the model fair at that time. */
export interface SimRow {
  ts: number;
  worldYesBid: number | null;
  worldYesAsk: number | null;
  /** Fair P(YES) at ts (open-minute basis); null when the model has no value. */
  fair: number | null;
  sigmaAnnual: number | null;
}

export interface SimMarket {
  ticker: string;
  outcomeYes: boolean;
  closeTime: number;
  twapSec: number;
  /** Recorded total volume, USD. */
  volumeUsd: number;
  /** Rows before close, in time order. */
  rows: SimRow[];
}

export interface SimFill {
  ticker: string;
  /** ts of the recorded row that triggered the fill (next row for "cross", same row for "volume"). */
  ts: number;
  /** ts of the row our quote was computed at. */
  quotedAt: number;
  side: "buy-yes" | "sell-yes";
  contracts: number;
  price: number;
  fairAtQuote: number;
  /** Fair at the next recorded row; null when unknown. */
  fairNext: number | null;
  /** contracts × (fairNext − price) for a buy, × (price − fairNext) for a sell; < 0 = moved against us. */
  markoutUsd: number | null;
  inventoryAfter: number;
}

export interface MarketSim {
  ticker: string;
  outcome: "yes" | "no";
  volumeUsd: number;
  quotedRows: number;
  fills: number;
  contracts: number;
  pnlUsd: number;
  maxInventory: number;
  markoutUsd: number;
  /** Mean of our YES ask − bid over rows where we quoted both sides. */
  avgSpreadOurs: number | null;
  /** Mean of World's YES ask − bid over those same rows. */
  avgSpreadWorld: number | null;
  /** Rows behind avgSpreadOurs / avgSpreadWorld (their weights in the totals). */
  spreadRowsOurs: number;
  spreadRowsWorld: number;
  /** Max over time of the worst settlement loss of the position held (= cash needed to carry it). */
  capitalUsd: number;
  endInventory: number;
  fillList: SimFill[];
}

export interface SimTotals {
  markets: number;
  marketsWithFills: number;
  pnlUsd: number;
  fills: number;
  contracts: number;
  maxInventory: number;
  markoutUsd: number;
  markoutPerContract: number | null;
  avgSpreadOurs: number | null;
  avgSpreadWorld: number | null;
  /** Max over markets: hourly markets do not overlap, so capital is reused. */
  capitalUsd: number;
}

export interface SimResult {
  fillRule: FillRule;
  fillRuleLabel: string;
  params: QuoteParams;
  markets: MarketSim[];
  totals: SimTotals;
}

const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/**
 * One market: at every row with a fair value and τ > TWAP window, quote with suggestQuotes given the
 * current inventory, apply the fill rule, and settle what is left at the real outcome ($1 YES, 0 NO).
 */
export function simulateMarket(m: SimMarket, rule: FillRule, params: QuoteParams): MarketSim {
  let cash = 0;
  let inv = 0;
  let maxInv = 0;
  let capital = 0;
  let quotedRows = 0;
  const ours: number[] = [];
  const world: number[] = [];
  const fillList: SimFill[] = [];
  const perSideUsd = m.rows.length > 0 ? m.volumeUsd / m.rows.length / 2 : 0;

  m.rows.forEach((row, i) => {
    const tau = m.closeTime - row.ts;
    if (row.fair === null || row.sigmaAnnual === null || !(tau > m.twapSec)) return;
    const q = suggestQuotes({
      fair: row.fair,
      sigmaAnnual: row.sigmaAnnual,
      tauSec: tau,
      twapWindowSec: m.twapSec,
      inventory: inv,
      params,
    });
    if (!q.quoting) return;
    quotedRows++;
    if (q.yesBid !== null && q.yesAsk !== null) {
      ours.push(q.yesAsk - q.yesBid);
      if (row.worldYesBid !== null && row.worldYesAsk !== null) world.push(row.worldYesAsk - row.worldYesBid);
    }
    const next = m.rows[i + 1];
    const fills: { side: SimFill["side"]; contracts: number; price: number; ts: number }[] = [];
    if (rule === "cross") {
      if (next) {
        if (q.yesBid !== null && next.worldYesAsk !== null && next.worldYesAsk <= q.yesBid) {
          fills.push({ side: "buy-yes", contracts: q.bidSize, price: q.yesBid, ts: next.ts });
        }
        if (q.yesAsk !== null && next.worldYesBid !== null && next.worldYesBid >= q.yesAsk) {
          fills.push({ side: "sell-yes", contracts: q.askSize, price: q.yesAsk, ts: next.ts });
        }
      }
    } else {
      // Takers selling YES (buying NO at 1 − our bid) hit our bid; takers buying YES lift our ask.
      if (q.yesBid !== null && row.worldYesBid !== null && q.yesBid > row.worldYesBid) {
        const n = Math.floor(Math.min(q.bidSize, perSideUsd / (1 - q.yesBid)) + 1e-9);
        if (n > 0) fills.push({ side: "buy-yes", contracts: n, price: q.yesBid, ts: row.ts });
      }
      if (q.yesAsk !== null && row.worldYesAsk !== null && q.yesAsk < row.worldYesAsk) {
        const n = Math.floor(Math.min(q.askSize, perSideUsd / q.yesAsk) + 1e-9);
        if (n > 0) fills.push({ side: "sell-yes", contracts: n, price: q.yesAsk, ts: row.ts });
      }
    }
    const fairNext = next?.fair ?? null;
    for (const f of fills) {
      const sign = f.side === "buy-yes" ? 1 : -1;
      cash -= sign * f.contracts * f.price;
      inv += sign * f.contracts;
      maxInv = Math.max(maxInv, Math.abs(inv));
      capital = Math.max(capital, -cash + Math.max(0, -inv));
      fillList.push({
        ticker: m.ticker,
        ts: f.ts,
        quotedAt: row.ts,
        side: f.side,
        contracts: f.contracts,
        price: f.price,
        fairAtQuote: row.fair,
        fairNext,
        markoutUsd: fairNext === null ? null : sign * f.contracts * (fairNext - f.price),
        inventoryAfter: inv,
      });
    }
  });

  return {
    ticker: m.ticker,
    outcome: m.outcomeYes ? "yes" : "no",
    volumeUsd: m.volumeUsd,
    quotedRows,
    fills: fillList.length,
    contracts: fillList.reduce((a, f) => a + f.contracts, 0),
    pnlUsd: cash + (m.outcomeYes ? inv : 0),
    maxInventory: maxInv,
    markoutUsd: fillList.reduce((a, f) => a + (f.markoutUsd ?? 0), 0),
    avgSpreadOurs: mean(ours),
    avgSpreadWorld: mean(world),
    spreadRowsOurs: ours.length,
    spreadRowsWorld: world.length,
    capitalUsd: capital,
    endInventory: inv,
    fillList,
  };
}

export function simulate(markets: SimMarket[], rule: FillRule, params: QuoteParams): SimResult {
  const sims = markets.map((m) => simulateMarket(m, rule, params));
  const contracts = sims.reduce((a, s) => a + s.contracts, 0);
  const markoutUsd = sims.reduce((a, s) => a + s.markoutUsd, 0);
  const weighted = (pick: (s: MarketSim) => [number | null, number]): number | null => {
    let sum = 0;
    let n = 0;
    for (const s of sims) {
      const [v, rows] = pick(s);
      if (v !== null && rows > 0) {
        sum += v * rows;
        n += rows;
      }
    }
    return n > 0 ? sum / n : null;
  };
  return {
    fillRule: rule,
    fillRuleLabel: FILL_RULE_LABELS[rule],
    params,
    markets: sims,
    totals: {
      markets: sims.length,
      marketsWithFills: sims.filter((s) => s.fills > 0).length,
      pnlUsd: sims.reduce((a, s) => a + s.pnlUsd, 0),
      fills: sims.reduce((a, s) => a + s.fills, 0),
      contracts,
      maxInventory: Math.max(0, ...sims.map((s) => s.maxInventory)),
      markoutUsd,
      markoutPerContract: contracts > 0 ? markoutUsd / contracts : null,
      avgSpreadOurs: weighted((s) => [s.avgSpreadOurs, s.spreadRowsOurs]),
      avgSpreadWorld: weighted((s) => [s.avgSpreadWorld, s.spreadRowsWorld]),
      capitalUsd: Math.max(0, ...sims.map((s) => s.capitalUsd)),
    },
  };
}

const PRICE_SCALE_VOLUME = 1e-6;

/**
 * Recorded market files + Phoenix candles -> simulation input. Fair uses the per-market open-minute basis
 * (Phoenix close of the minute ending at open minus World's open price); no basis = no fair = no quotes.
 */
export function prepareSimMarkets(
  markets: WorldMarketFile[],
  candles: Candle1m[],
  bases: Map<string, number>,
): SimMarket[] {
  const byT = candleIndex(candles);
  return markets.map((m) => {
    const yes = m.prices.yes.filter((q) => q.ts < m.market.closeTime).sort((a, b) => a.ts - b.ts);
    const basis = bases.get(m.ticker);
    return {
      ticker: m.ticker,
      outcomeYes: m.market.result === "yes",
      closeTime: m.market.closeTime,
      twapSec: twapSecOf(m),
      volumeUsd: (m.market.volume ?? 0) * PRICE_SCALE_VOLUME,
      rows: yes.map((q) => {
        const model = modelAt(m, q.ts, byT, basis);
        return {
          ts: q.ts,
          worldYesBid: Number.isFinite(q.bid) ? q.bid : null,
          worldYesAsk: Number.isFinite(q.ask) ? q.ask : null,
          fair: model?.pYes ?? null,
          sigmaAnnual: model?.sigmaAnnual ?? null,
        };
      }),
    };
  });
}

export const DEFAULT_SIM_PARAMS: QuoteParams = DEFAULT_QUOTE_PARAMS;
/** Spread settings reported side by side: multipliers on k. */
export const SPREAD_MULTIPLIERS = [0.5, 1, 2] as const;

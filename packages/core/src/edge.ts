import { feeBreakdown } from "./fees.js";
import { anyStale, FRESHNESS_LIMITS_MS } from "./freshness.js";
import { sizePosition } from "./kelly.js";
import type { DataMode, FairValue, Idea, IdeaReason, Input, Market, Quote, Source } from "./types.js";
import { fairYes } from "./updown.js";
import { realizedVolAnnualized } from "./volatility.js";

export interface EdgeParams {
  /** World platform fee scale, integer 0–999 (see fees.ts). */
  platformFeeScale: number;
  /** World protocol fee per contract; omitted = 0 and flagged unverified. */
  protocolFeePerContract?: number;
  /** Expected slippage per contract, in CASH. */
  slippagePerContract: number;
  /** Minimum net edge per contract to be actionable. Default 0.02. */
  minNetEdge?: number;
  /** Markets with fewer seconds left are not actionable. Default 180. */
  minSecondsToExpiry?: number;
  /** Settlement TWAP window; markets inside it are never actionable. Default 60. */
  twapSec?: number;
  bankroll: number;
  /** Kelly multiplier. Default 0.25. */
  kellyFraction?: number;
  maxStake: number;
  maxBankrollShare: number;
  /** Per-source freshness limits; defaults to FRESHNESS_LIMITS_MS. */
  freshnessLimitsMs?: Record<Source, number>;
  /** "fixture" ideas are never actionable. Default "live". */
  dataMode?: DataMode;
}

export interface BuildIdeasInput {
  market: Market;
  quotes: Quote[];
  /** null when no fair value could be computed (e.g. no reference price). */
  fairValue: FairValue | null;
  params: EdgeParams;
  nowMs: number;
}

/**
 * One buy idea per outcome of `market`. Reason precedence (first match wins):
 * market-closed > fixture-data > no-open-price > too-close-to-expiry > no-ask > stale-input >
 * no-reference > unverified-fees > below-threshold > ok.
 * Numbers are filled in wherever they can be computed, even when the idea is not actionable.
 * No ask → price, grossEdge, netEdge null; no fair value → fairProbability, grossEdge, netEdge null.
 * Fees are always present (at price 0 when there is no ask). netEdge = grossEdge − fees.total.
 * suggestedStakeCash and kellyFraction (share of bankroll staked) are 0 unless actionable.
 */
export function buildIdeas({ market, quotes, fairValue, params, nowMs }: BuildIdeasInput): Idea[] {
  const minNetEdge = params.minNetEdge ?? 0.02;
  const minSecondsToExpiry = params.minSecondsToExpiry ?? 180;
  const twapSec = params.twapSec ?? 60;
  const limits = params.freshnessLimitsMs ?? FRESHNESS_LIMITS_MS;
  const dataMode = params.dataMode ?? "live";
  const createdAt = new Date(nowMs).toISOString();
  const secondsLeft = (Date.parse(market.closeTime) - nowMs) / 1000;
  // An unparseable close time counts as too close (never actionable).
  const tooClose = !(secondsLeft >= Math.max(minSecondsToExpiry, twapSec));

  return market.outcomes.map((outcome) => {
    const quote = quotes.find((q) => q.mint === outcome.mint);
    const ask = quote?.ask ?? null;
    const rawFair = fairValue?.probabilities[outcome.name];
    const fair = rawFair !== undefined && Number.isFinite(rawFair) ? rawFair : null;

    const inputs: Input[] = [...(fairValue?.inputs ?? [])];
    if (quote && ask !== null) {
      inputs.push({
        value: ask,
        source: "world",
        fetchedAt: quote.fetchedAt,
        label: `World ${outcome.name} ask`,
      });
    }

    const fees = feeBreakdown({
      price: ask ?? 0,
      platformFeeScale: params.platformFeeScale,
      protocolFeePerContract: params.protocolFeePerContract,
      slippagePerContract: params.slippagePerContract,
    });
    const grossEdge = ask !== null && fair !== null ? fair - ask : null;
    const netEdge = grossEdge !== null ? grossEdge - fees.total : null;

    let reason: IdeaReason;
    if (market.status !== "active") reason = "market-closed";
    else if (dataMode === "fixture") reason = "fixture-data";
    else if (market.variant === "updown" && market.openPriceUsd === null) reason = "no-open-price";
    else if (tooClose) reason = "too-close-to-expiry";
    else if (ask === null) reason = "no-ask";
    else if (anyStale(inputs, nowMs, limits)) reason = "stale-input";
    else if (fair === null || netEdge === null) reason = "no-reference";
    else if (fees.unverified.length > 0) reason = "unverified-fees";
    else if (netEdge < minNetEdge) reason = "below-threshold";
    else reason = "ok";

    const actionable = reason === "ok";
    const sizing =
      actionable && fair !== null && ask !== null
        ? sizePosition({
            pFair: fair,
            price: ask,
            feePerContract: fees.total,
            bankroll: params.bankroll,
            fraction: params.kellyFraction ?? 0.25,
            maxStake: params.maxStake,
            maxBankrollShare: params.maxBankrollShare,
          })
        : null;

    return {
      id: `${market.ticker}:${outcome.name}:buy`,
      marketTicker: market.ticker,
      outcome: outcome.name,
      side: "buy",
      price: ask,
      fairProbability: fair,
      grossEdge,
      fees,
      netEdge,
      suggestedStakeCash: sizing?.stake ?? 0,
      kellyFraction: sizing?.kellyUsed ?? 0,
      dataMode,
      actionable,
      reason,
      inputs,
      createdAt,
    };
  });
}

/** Minimal structural view of a Phoenix snapshot, so core never imports a venue package. */
export interface ReferenceSnapshot {
  markPrice: number;
  /** ISO-8601 */
  fetchedAt: string;
}

const CANDLE_MS = 60_000;
/** The newest closed candle must have ended at most this long ago. */
const MAX_CANDLE_AGE_MS = 120_000;

/** Minimal structural view of a 1-minute candle. */
export interface CloseCandle {
  /** candle start, ms since epoch */
  t: number;
  c: number;
  /** false for the still-forming bar, which is dropped */
  isFinal: boolean;
}

export interface FairValueUpDownInput {
  market: Market;
  phoenixSnapshot: ReferenceSnapshot;
  /** 1-minute candles, oldest first. */
  candles1m: CloseCandle[];
  nowMs: number;
  /** Default 60. */
  twapSec?: number;
  /** Number of closed candles used for volatility. Default 120. */
  volLookback?: number;
  /** Additive USD basis Phoenix mark → Chainlink. Default 0. */
  basis?: number;
  /** When the market (and its open price) was read from World; default nowMs. */
  marketFetchedAt?: string;
}

/**
 * Up/Down fair value from the Phoenix mark, World open price, realized vol of final 1-minute
 * candles and seconds left (see updown.ts). Returns null when it cannot be priced: no open
 * price, not an Up/Down market, fewer than 3 final candles, stale candles (newest ended >120 s ago) or a gap in the 1-minute series.
 */
export function fairValueUpDown({
  market,
  phoenixSnapshot,
  candles1m,
  nowMs,
  twapSec = 60,
  volLookback = 120,
  basis = 0,
  marketFetchedAt,
}: FairValueUpDownInput): FairValue | null {
  if (market.variant !== "updown" || market.openPriceUsd === null) return null;
  const used = candles1m.filter((c) => c.isFinal).slice(-volLookback);
  const newest = used[used.length - 1];
  if (used.length < 3 || !newest) return null;
  // Stale or gappy history would pass off old/partial data as current volatility.
  const lastEndMs = newest.t + CANDLE_MS;
  if (!Number.isFinite(lastEndMs) || nowMs - lastEndMs > MAX_CANDLE_AGE_MS) return null;
  for (let i = 1; i < used.length; i++) {
    if ((used[i]?.t ?? Number.NaN) - (used[i - 1]?.t ?? Number.NaN) !== CANDLE_MS) return null;
  }
  const closes = used.map((c) => c.c);
  const sigma = realizedVolAnnualized(closes, 1);
  const tauSec = (Date.parse(market.closeTime) - nowMs) / 1000;
  if (!Number.isFinite(tauSec)) return null;
  const { pYes } = fairYes({
    S: phoenixSnapshot.markPrice,
    K: market.openPriceUsd,
    tauSec,
    sigmaAnnual: sigma,
    twapSec,
    basis,
  });
  const now = new Date(nowMs).toISOString();
  const asset = market.asset ?? "asset";
  return {
    marketTicker: market.ticker,
    method: "updown-lognormal-twap",
    probabilities: { YES: pYes, NO: 1 - pYes },
    inputs: [
      {
        value: phoenixSnapshot.markPrice,
        source: "phoenix",
        fetchedAt: phoenixSnapshot.fetchedAt,
        label: `Phoenix ${asset} mark (USD)`,
      },
      {
        value: market.openPriceUsd,
        source: "world",
        fetchedAt: marketFetchedAt ?? now,
        label: "World open price (USD)",
        static: true, // immutable once published; never stale
      },
      {
        value: sigma,
        source: "model",
        fetchedAt: new Date(lastEndMs).toISOString(),
        label: `Realized vol, last ${closes.length} closed 1m candles, annualized`,
      },
      { value: tauSec, source: "model", fetchedAt: now, label: "Seconds to close" },
    ],
  };
}

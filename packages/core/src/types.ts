/** Shared types for spec 001. See specs/001-world-fair-value/data-model.md. */

export type Source = "world" | "phoenix" | "bookmaker" | "model";

/** One observed value with where and when it came from (constitution II). */
export interface Input {
  value: number;
  source: Source;
  /** ISO-8601 UTC */
  fetchedAt: string;
  label: string;
  /** Immutable once published (e.g. World open price): keeps source + time, skipped by staleness checks. */
  static?: true;
}

export type MarketVariant = "updown" | "match";
export type MarketStatus = "active" | "closed" | "resolved";

export interface Outcome {
  name: string;
  mint: string;
}

export interface Market {
  ticker: string;
  seriesTicker: string;
  variant: MarketVariant;
  /** Up/Down only, e.g. "BTC" */
  asset?: string;
  windowMinutes?: number;
  openTime: string;
  closeTime: string;
  /** Up/Down only; null until World publishes it */
  openPriceUsd: number | null;
  outcomes: Outcome[];
  status: MarketStatus;
}

/** Best bid/ask for one outcome, prices in [0, 1]. */
export interface Quote {
  mint: string;
  bid: number | null;
  ask: number | null;
  bidSize: number | null;
  askSize: number | null;
  source: "world";
  fetchedAt: string;
}

export type FairValueMethod = "updown-lognormal-twap" | "devig-proportional";

export interface FairValue {
  marketTicker: string;
  method: FairValueMethod;
  /** keyed by outcome name */
  probabilities: Record<string, number>;
  inputs: Input[];
}

/** Costs per contract, in CASH (outcome pays 1). */
export interface FeeBreakdown {
  worldProtocol: number;
  worldPlatform: number;
  slippage: number;
  total: number;
  /** names of components that are parameters, not confirmed from a live quote */
  unverified: string[];
}

export type IdeaReason =
  | "ok"
  | "market-closed"
  | "fixture-data"
  | "stale-input"
  | "no-open-price"
  | "too-close-to-expiry"
  | "no-ask"
  | "no-reference"
  | "unverified-fees"
  | "below-threshold";

export type DataMode = "live" | "fixture";

export interface Idea {
  id: string;
  marketTicker: string;
  outcome: string;
  side: "buy";
  /** ask; null when the outcome has no ask */
  price: number | null;
  /** null when there is no fair value for the outcome */
  fairProbability: number | null;
  /** null when price or fairProbability is null */
  grossEdge: number | null;
  fees: FeeBreakdown;
  /** grossEdge − fees.total; null when grossEdge is null */
  netEdge: number | null;
  suggestedStakeCash: number;
  /** share of bankroll actually staked (suggestedStakeCash / bankroll), not the Kelly multiplier */
  kellyFraction: number;
  /** "fixture" ideas use hand-built World data and are never actionable */
  dataMode: DataMode;
  actionable: boolean;
  reason: IdeaReason;
  inputs: Input[];
  createdAt: string;
}

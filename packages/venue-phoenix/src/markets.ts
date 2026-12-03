/**
 * Pinned Phoenix market metadata (spec 004, SC-003). The order check must not take the market
 * account, lot decimals or tick size from the server summary it is checking: a summary that moves
 * all three together (lots ×100, decimals +2) shows the same size while the market sees 100×. So
 * the browser and the checkers use this table instead, and the builder refuses to build when the
 * live exchange disagrees with it.
 *
 * Source: Phoenix /v1/view/exchange/markets (perp-api.phoenix.trade), read 3 Dec 2026 12:24 UTC,
 * and cross-checked the same day with the Rise SDK 0.11.1 `client.exchange.market(symbol)` (which
 * loads the on-chain static market params). If Phoenix migrates a market, the builder refuses with
 * "unknown-symbol" until this table is updated (and reviewed: it is signing-relevant).
 *
 * No imports: the browser bundles this file through @edge-desk/ticket without the SDK.
 */

export interface PinnedPhoenixMarket {
  /** Phoenix market (orderbook) account. */
  marketAccount: string;
  /** Base lots per base unit = 10^baseLotsDecimals. */
  baseLotsDecimals: number;
  /** Quote lots per base lot per tick. */
  tickSize: number;
}

export const PHOENIX_MARKETS: Readonly<Record<string, Readonly<PinnedPhoenixMarket>>> = Object.freeze({
  SOL: Object.freeze({
    marketAccount: "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2",
    baseLotsDecimals: 2,
    tickSize: 100,
  }),
  BTC: Object.freeze({
    marketAccount: "AXFz1MuzMUBHi5UKJuK3FDCQ73o3rSzubGU2mPr4LLU7",
    baseLotsDecimals: 4,
    tickSize: 100,
  }),
  ETH: Object.freeze({
    marketAccount: "9u7aqptdRFbsnnoHtjK13E5JkeM14EW5fAKTRPidVF88",
    baseLotsDecimals: 3,
    tickSize: 100,
  }),
});

/** The pinned market for `symbol`, or null when Edge Desk has none (refuse the order). */
export function pinnedPhoenixMarket(symbol: string): Readonly<PinnedPhoenixMarket> | null {
  return Object.hasOwn(PHOENIX_MARKETS, symbol) ? (PHOENIX_MARKETS[symbol] ?? null) : null;
}

/** True when live market metadata equals the pinned entry for `symbol`. */
export function matchesPinnedMarket(
  symbol: string,
  live: { marketAccount: string; baseLotsDecimals: number; tickSize: number },
): boolean {
  const p = pinnedPhoenixMarket(symbol);
  return (
    p !== null &&
    live.marketAccount === p.marketAccount &&
    live.baseLotsDecimals === p.baseLotsDecimals &&
    live.tickSize === p.tickSize
  );
}

import {
  baseUnitsToBaseLotsWithMarketParams,
  buildSubaccountMarginInputsFromSnapshot,
  createMarginCalculator,
  createPhoenixClient,
  type ExchangeMarketSnapshot,
  type MarginCalculator,
  type MarginSnapshotSubaccount,
  type MarketParams,
  priceUsdToTicksWithMarketParams,
  type SubaccountMarginInputs,
  spotCollateralParamsFromAssets,
} from "@ellipsis-labs/rise";
import { DEFAULT_PHOENIX_API_URL, type OrderSide } from "./orders.js";

/**
 * Margin preview for a hedge before signing (spec 003, US3), using Phoenix's own Rise margin
 * calculator: the trader's current cross-margin account plus a simulated fill at the mark.
 * Slippage and fees are not modelled in the fill. Liquidation is the SDK's local estimate;
 * Phoenix's Hawkeye simulation is the authoritative view.
 */

export type MarginPreview =
  | {
      available: true;
      symbol: string;
      side: OrderSide;
      baseLots: string;
      /** Extra initial margin the fill needs, USD (negative when it reduces an existing position). */
      marginRequiredUsd: number;
      /** Estimated liquidation price of the resulting position, USD; null when none (flat or no bound). */
      estLiquidationPriceUsd: number | null;
      /** Effective collateral after the fill minus its initial margin, USD. Negative: order would be rejected. */
      freeCollateralAfterUsd: number;
      riskTierAfter: string;
      markPriceUsd: number;
      source: "phoenix";
      computedAt: string;
    }
  | { available: false; reason: string };

const QUOTE_LOTS_PER_USD = 1_000_000;

const usd = (quoteLots: string | bigint): number => Number(quoteLots) / QUOTE_LOTS_PER_USD;

const EMPTY_SUBACCOUNT: SubaccountMarginInputs = {
  subaccountIndex: 0,
  collateralBalanceQuoteLots: "0",
  markets: [],
};

export type ExchangeMarketForMargin = Pick<
  ExchangeMarketSnapshot,
  "symbol" | "assetId" | "tickSize" | "baseLotsDecimals" | "leverageTiers" | "riskFactors" | "isolatedOnly"
>;

/** Risk factors come in bps and in percent; prefer bps, else convert percent (50 → 5000 bps). */
const bps = (valueBps: number | undefined, pct: number): string => String(valueBps ?? Math.round(pct * 100));

/**
 * Margin-calculator params for one market from the exchange cache plus current prices
 * (the "cache-backed" flow in docs.phoenix.trade/sdk/margin).
 */
export function marketParamsFromExchange(
  market: ExchangeMarketForMargin,
  markPriceUsd: number,
  indexPriceUsd?: number,
): MarketParams {
  const units = { tickSize: market.tickSize, baseLotsDecimals: market.baseLotsDecimals };
  const rf = market.riskFactors;
  return {
    symbol: market.symbol,
    assetId: market.assetId,
    markPriceTicks: priceUsdToTicksWithMarketParams(markPriceUsd, units).toString(),
    ...(indexPriceUsd !== undefined && indexPriceUsd > 0
      ? { indexPriceTicks: priceUsdToTicksWithMarketParams(indexPriceUsd, units).toString() }
      : {}),
    tickSize: market.tickSize.toString(),
    baseLotDecimals: market.baseLotsDecimals,
    leverageTiers: market.leverageTiers.map((tier) => ({
      upperBoundSize: tier.maxSizeBaseLots.toString(),
      maxLeverage: String(tier.maxLeverage),
      limitOrderRiskFactorBps: String(tier.limitOrderRiskFactor),
    })),
    riskFactors: {
      maintenanceMarginFactorBps: bps(rf.maintenanceBps, rf.maintenance),
      backstopMarginFactorBps: bps(rf.backstopBps, rf.backstop),
      highRiskMarginFactorBps: bps(rf.highRiskBps, rf.highRisk),
    },
    cancelOrderRiskFactorBps: bps(rf.cancelOrderBps, rf.cancelOrder),
    upnlRiskFactor: bps(rf.upnlBps, rf.upnl),
    upnlRiskFactorForWithdrawals: bps(rf.upnlForWithdrawalsBps, rf.upnlForWithdrawals),
    isolatedOnly: market.isolatedOnly,
  };
}

/** Pure part of the preview: no network, so it is unit-tested with hand-built market params. */
export function computeMarginPreview(params: {
  calculator: MarginCalculator;
  /** Cross-margin subaccount 0 from the trader state snapshot; undefined when it does not exist. */
  subaccount: MarginSnapshotSubaccount | undefined;
  symbol: string;
  side: OrderSide;
  baseUnits: number | string;
  now?: Date;
}): MarginPreview {
  const { calculator, symbol, side } = params;
  const market = calculator.markets[symbol];
  if (!market) return { available: false, reason: `unknown-symbol: ${symbol}` };
  let baseLots: bigint;
  try {
    baseLots = baseUnitsToBaseLotsWithMarketParams(params.baseUnits, {
      baseLotsDecimals: market.baseLotDecimals,
    });
  } catch {
    return { available: false, reason: "invalid-input: baseUnits must be a non-negative decimal" };
  }
  if (baseLots <= 0n) return { available: false, reason: "invalid-input: below one lot" };

  try {
    const inputs = params.subaccount
      ? buildSubaccountMarginInputsFromSnapshot(params.subaccount)
      : EMPTY_SUBACCOUNT;
    const before = calculator.computeSubaccountMarginFromInputs(inputs);
    const fill = calculator.simulatePositionFill({
      subaccount: inputs,
      symbol,
      side: side === "long" ? "bid" : "ask",
      baseLots: baseLots.toString(),
      priceTicks: market.markPriceTicks.toString(),
      marginMode: "cross",
    });
    const after = fill.margin.margin;
    return {
      available: true,
      symbol,
      side,
      baseLots: baseLots.toString(),
      marginRequiredUsd: usd(after.initialMarginQuoteLots) - usd(before.margin.initialMarginQuoteLots),
      estLiquidationPriceUsd: fill.liquidationPrice?.liquidationPriceUsd ?? null,
      freeCollateralAfterUsd: usd(after.effectiveCollateralQuoteLots) - usd(after.initialMarginQuoteLots),
      riskTierAfter: String(after.riskTier),
      markPriceUsd: fill.priceUsd,
      source: "phoenix",
      computedAt: (params.now ?? new Date()).toISOString(),
    };
  } catch (err) {
    return { available: false, reason: `margin-error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Margin required and estimated liquidation price for a market order of `baseUnits` on `symbol`
 * by `authority`'s default cross-margin account. Never throws: failures come back as unavailable.
 */
export async function previewMargin(
  authority: string,
  symbol: string,
  side: OrderSide,
  baseUnits: number | string,
  options: { apiUrl?: string } = {},
): Promise<MarginPreview> {
  const client = createPhoenixClient({ apiUrl: options.apiUrl ?? DEFAULT_PHOENIX_API_URL, ws: false });
  const api = client.api;
  try {
    const [exchange, stats, assets, trader] = await Promise.all([
      client.exchange.ready(),
      api.markets().getLatestMarketsStats(),
      api.collateral().getAssets(),
      api.traders().getTraderStateSnapshot(authority, { traderPdaIndex: 0 }),
    ]);
    if (trader.snapshot.capabilities.state === "uninitialized") {
      return { available: false, reason: "account-not-activated" };
    }
    const statsBySymbol = new Map(stats.markets.map((m) => [m.symbol, m]));
    const params: MarketParams[] = [];
    for (const market of exchange.markets) {
      const s = statsBySymbol.get(market.symbol);
      if (!s || !(s.mark_price > 0)) continue;
      params.push(marketParamsFromExchange(market, s.mark_price, s.oracle_price));
    }
    const symbolsByAssetId = new Map(exchange.markets.map((m) => [m.assetId, m.symbol]));
    const calculator = createMarginCalculator(
      params,
      spotCollateralParamsFromAssets(assets, symbolsByAssetId),
    );
    const subaccount = trader.snapshot.subaccounts.find((s) => s.subaccountIndex === 0);
    return computeMarginPreview({ calculator, subaccount, symbol, side, baseUnits });
  } catch (err) {
    return { available: false, reason: `api-error: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    client.dispose();
  }
}

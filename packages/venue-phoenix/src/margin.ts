import {
  baseUnitsToBaseLotsWithMarketParams,
  buildSubaccountMarginInputsFromSnapshot,
  createMarginCalculator,
  type ExchangeMarketSnapshot,
  type MarginCalculator,
  type MarginSnapshotSubaccount,
  type MarketParams,
  type PhoenixClient,
  priceUsdToTicksWithMarketParams,
  type SubaccountMarginInputs,
  spotCollateralParamsFromAssets,
  ticksToUsdWithMarketParams,
} from "@ellipsis-labs/rise";
import { DEFAULT_TIMEOUT_MS, withDeadline } from "./client.js";
import {
  DEFAULT_PHOENIX_API_URL,
  DEFAULT_SOLANA_RPC_URL,
  type OrderSide,
  orderFees,
  worstPriceUsd,
} from "./orders.js";
import {
  cachedAssets,
  type MarketsStats,
  sharedPhoenixClient,
  type TicketReads,
  type TraderSnapshot,
  ticketReads,
} from "./session.js";

/**
 * Margin preview for a hedge before signing (spec 003, US3), using Phoenix's own Rise margin
 * calculator: the trader's current cross-margin account plus a simulated fill.
 * Conservative by construction: the fill is simulated at the order's adverse limit (worst) price,
 * and the maximum taker + builder fee is taken out of collateral. Liquidation is the SDK's local
 * estimate; Phoenix's Hawkeye simulation is the authoritative view.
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
      /** Simulated fill price: the adverse limit (mark ∓ maxSlippageBps), rounded against the trader. */
      fillPriceUsd: number;
      /** Fees deducted from collateral in the simulation: taker + builder, conservative bound. */
      feesUsd: number;
      /** Always true: worst-price fill and maximum fees. */
      conservative: true;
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
  maxSlippageBps: number;
  /** Phoenix taker fee rate for the market (fraction of notional). */
  takerFeeRate: number;
  builderBps?: number;
  now?: Date;
}): MarginPreview {
  const { calculator, symbol, side } = params;
  const market = calculator.markets[symbol];
  if (!market) return { available: false, reason: "unknown-symbol" };
  let baseLots: bigint;
  try {
    baseLots = baseUnitsToBaseLotsWithMarketParams(params.baseUnits, {
      baseLotsDecimals: market.baseLotDecimals,
    });
  } catch {
    return { available: false, reason: "invalid-input" };
  }
  if (baseLots <= 0n) return { available: false, reason: "invalid-input" };
  const builderBps = params.builderBps ?? 0;
  if (
    !Number.isFinite(params.takerFeeRate) ||
    params.takerFeeRate < 0 ||
    !Number.isFinite(builderBps) ||
    builderBps < 0 ||
    !Number.isFinite(params.maxSlippageBps) ||
    params.maxSlippageBps < 1 ||
    params.maxSlippageBps > 5000
  ) {
    return { available: false, reason: "invalid-input" };
  }

  try {
    const inputs = params.subaccount
      ? buildSubaccountMarginInputsFromSnapshot(params.subaccount)
      : EMPTY_SUBACCOUNT;
    const units = { tickSize: market.tickSize, baseLotsDecimals: market.baseLotDecimals };
    const markPriceUsd = ticksToUsdWithMarketParams(market.markPriceTicks, units);
    const worst = worstPriceUsd(markPriceUsd, side, params.maxSlippageBps);
    // Round against the trader: up for a buy, down for a sell.
    const fillTicks = priceUsdToTicksWithMarketParams(worst, units, side === "long" ? "ceil" : "floor");
    const fillPriceUsd = ticksToUsdWithMarketParams(fillTicks, units);
    const baseUnits = Number(baseLots) / 10 ** market.baseLotDecimals;
    const { maxFeeUsd } = orderFees({
      baseUnits,
      markPriceUsd,
      worstPriceUsd: fillPriceUsd,
      takerFeeRate: params.takerFeeRate,
      builderBps,
    });
    const feeQuoteLots = BigInt(Math.ceil(maxFeeUsd * QUOTE_LOTS_PER_USD));
    const before = calculator.computeSubaccountMarginFromInputs(inputs);
    const fill = calculator.simulatePositionFill({
      subaccount: inputs,
      symbol,
      side: side === "long" ? "bid" : "ask",
      baseLots: baseLots.toString(),
      priceTicks: fillTicks.toString(),
      feeQuoteLots: feeQuoteLots.toString(),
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
      markPriceUsd,
      fillPriceUsd,
      feesUsd: Number(feeQuoteLots) / QUOTE_LOTS_PER_USD,
      conservative: true,
      source: "phoenix",
      computedAt: (params.now ?? new Date()).toISOString(),
    };
  } catch {
    // Stable reason only; upstream/SDK text is not exposed.
    return { available: false, reason: "margin-error" };
  }
}

/** Everything the margin preview reads, fetched by the caller (shared with the order build). */
export interface MarginData {
  exchange: { markets: readonly ExchangeMarketSnapshot[] };
  stats: MarketsStats;
  assets: Awaited<ReturnType<typeof cachedAssets>>;
  trader: TraderSnapshot;
}

/** Margin preview from already-fetched data. Never throws. */
export function previewMarginFromData(
  data: MarginData,
  symbol: string,
  side: OrderSide,
  baseUnits: number | string,
  options: { maxSlippageBps: number; builderBps?: number },
): MarginPreview {
  try {
    const { exchange, stats, assets, trader } = data;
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
    const market = exchange.markets.find((m) => m.symbol === symbol);
    if (!market) return { available: false, reason: "unknown-symbol" };
    return computeMarginPreview({
      calculator,
      subaccount,
      symbol,
      side,
      baseUnits,
      maxSlippageBps: options.maxSlippageBps,
      takerFeeRate: market.takerFee,
      ...(options.builderBps !== undefined ? { builderBps: options.builderBps } : {}),
    });
  } catch {
    return { available: false, reason: "margin-error" };
  }
}

/**
 * Margin preview on a client with per-ticket reads (shared with the order build). Exchange
 * metadata and assets come from the shared caches. Never throws.
 */
export async function previewMarginWith(
  client: PhoenixClient,
  apiUrl: string,
  reads: TicketReads,
  symbol: string,
  side: OrderSide,
  baseUnits: number | string,
  options: { maxSlippageBps: number; builderBps?: number; timeoutMs?: number },
): Promise<MarginPreview> {
  let data: MarginData;
  try {
    const [exchange, stats, assets, trader] = await withDeadline(
      Promise.all([client.exchange.ready(), reads.stats(), cachedAssets(client, apiUrl), reads.trader()]),
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      "margin preview",
    );
    data = { exchange, stats, assets, trader };
  } catch {
    return { available: false, reason: "api-error" };
  }
  return previewMarginFromData(data, symbol, side, baseUnits, options);
}

/**
 * Conservative margin required and estimated liquidation price for a market order of `baseUnits`
 * on `symbol` by `authority`'s default cross-margin account, at the same slippage limit and builder
 * fee as the order. Never throws: failures come back as unavailable with a stable reason.
 */
export async function previewMargin(
  authority: string,
  symbol: string,
  side: OrderSide,
  baseUnits: number | string,
  options: {
    maxSlippageBps: number;
    builderBps?: number;
    apiUrl?: string;
    rpcUrl?: string;
    timeoutMs?: number;
  },
): Promise<MarginPreview> {
  const apiUrl = options.apiUrl ?? DEFAULT_PHOENIX_API_URL;
  const client = sharedPhoenixClient(apiUrl, options.rpcUrl ?? DEFAULT_SOLANA_RPC_URL);
  return previewMarginWith(client, apiUrl, ticketReads(client, authority), symbol, side, baseUnits, options);
}

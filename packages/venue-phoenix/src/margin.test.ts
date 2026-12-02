import { createMarginCalculator } from "@ellipsis-labs/rise";
import { describe, expect, it } from "vitest";
import { computeMarginPreview, type ExchangeMarketForMargin, marketParamsFromExchange } from "./margin.js";

// SOL market parameters as read from the Phoenix exchange snapshot on 2 Dec 2026.
const SOL: ExchangeMarketForMargin = {
  symbol: "SOL",
  assetId: 0,
  tickSize: 100,
  baseLotsDecimals: 2,
  leverageTiers: [
    { maxLeverage: 25, maxSizeBaseLots: 32164684n, limitOrderRiskFactor: 10000 },
    { maxLeverage: 1, maxSizeBaseLots: 32164685n, limitOrderRiskFactor: 10000 },
  ],
  riskFactors: {
    maintenance: 50,
    maintenanceBps: 5000,
    backstop: 20,
    backstopBps: 2000,
    highRisk: 10,
    highRiskBps: 1000,
    upnl: 100,
    upnlBps: 10000,
    upnlForWithdrawals: 70,
    upnlForWithdrawalsBps: 7000,
    cancelOrder: 75,
    cancelOrderBps: 7500,
  },
  isolatedOnly: false,
};

const calculator = createMarginCalculator([marketParamsFromExchange(SOL, 150)]);
// 1,000 USD of quote collateral (quote lots are 1e-6 USD), no positions.
const subaccount = { subaccountIndex: 0, collateral: "1000000000", positions: [], orders: [] };
const now = new Date("2026-12-02T12:00:00Z");

describe("marketParamsFromExchange", () => {
  it("converts prices to ticks and prefers bps risk factors", () => {
    const p = marketParamsFromExchange(SOL, 150, 149.5);
    expect(p.markPriceTicks).toBe("15000"); // 150 USD · 1e6 / (100 · 100)
    expect(p.indexPriceTicks).toBe("14950");
    expect(p.riskFactors.maintenanceMarginFactorBps).toBe("5000");
    expect(p.leverageTiers[0]).toEqual({
      upperBoundSize: "32164684",
      maxLeverage: "25",
      limitOrderRiskFactorBps: "10000",
    });
  });
  it("falls back from percent to bps when bps are missing", () => {
    const { maintenanceBps: _m, ...rf } = SOL.riskFactors;
    const p = marketParamsFromExchange({ ...SOL, riskFactors: rf }, 150);
    expect(p.riskFactors.maintenanceMarginFactorBps).toBe("5000");
  });
});

describe("computeMarginPreview", () => {
  const common = { calculator, subaccount, symbol: "SOL", maxSlippageBps: 50, takerFeeRate: 0.00035, now };

  it("1 SOL short at 25×: 6 USD initial margin, worst-price fill and max fees, liquidates above mark", () => {
    const r = computeMarginPreview({ ...common, side: "short", baseUnits: 1 });
    if (!r.available) throw new Error(r.reason);
    expect(r.conservative).toBe(true);
    expect(r.baseLots).toBe("100");
    expect(r.marginRequiredUsd).toBeCloseTo(6, 6);
    expect(r.markPriceUsd).toBe(150);
    expect(r.fillPriceUsd).toBeCloseTo(149.25, 9); // 150 · (1 − 0.005)
    expect(r.feesUsd).toBeCloseTo(0.0525, 9); // 150 · 1 · 3.5 bps (mark ≥ worst for a short)
    // 1,000 − fee − 0.75 adverse fill − 6 initial margin
    expect(r.freeCollateralAfterUsd).toBeCloseTo(1000 - 0.0525 - 0.75 - 6, 6);
    expect(r.estLiquidationPriceUsd as number).toBeGreaterThan(150);
    expect(r.computedAt).toBe(now.toISOString());
  });

  it("a long fills at mark + slippage and pays builder fees at worst-price notional", () => {
    const r = computeMarginPreview({ ...common, side: "long", baseUnits: 1, builderBps: 2 });
    if (!r.available) throw new Error(r.reason);
    expect(r.fillPriceUsd).toBeCloseTo(150.75, 9);
    expect(r.feesUsd).toBeGreaterThanOrEqual(150.75 * (0.00035 + 0.0002)); // ceil to quote lots
    expect(r.feesUsd).toBeLessThan(150.75 * (0.00035 + 0.0002) + 1e-6);
    expect(r.freeCollateralAfterUsd).toBeLessThan(1000 - 6 - 0.75);
  });

  it("is more conservative than a fill at mark without fees", () => {
    const r = computeMarginPreview({ ...common, side: "long", baseUnits: 100 });
    const atMark = computeMarginPreview({
      ...common,
      side: "long",
      baseUnits: 100,
      maxSlippageBps: 1,
      takerFeeRate: 0,
    });
    if (!r.available || !atMark.available) throw new Error("unavailable");
    expect(r.estLiquidationPriceUsd as number).toBeGreaterThan(atMark.estLiquidationPriceUsd as number);
    expect(r.estLiquidationPriceUsd as number).toBeLessThan(150);
  });

  it("a small long has no liquidation price", () => {
    const small = computeMarginPreview({ ...common, side: "long", baseUnits: "2.5" });
    if (!small.available) throw new Error(small.reason);
    expect(small.estLiquidationPriceUsd).toBeNull(); // 375 USD long on 1,000 USD collateral
  });

  it("no subaccount means zero collateral", () => {
    const empty = computeMarginPreview({ ...common, subaccount: undefined, side: "long", baseUnits: 1 });
    if (!empty.available) throw new Error(empty.reason);
    expect(empty.freeCollateralAfterUsd).toBeLessThan(0);
  });

  it("reports stable reasons for unknown symbols and bad inputs", () => {
    expect(computeMarginPreview({ ...common, symbol: "BTC", side: "long", baseUnits: 1 })).toEqual({
      available: false,
      reason: "unknown-symbol",
    });
    expect(computeMarginPreview({ ...common, side: "long", baseUnits: "0.001" })).toEqual({
      available: false,
      reason: "invalid-input",
    });
    expect(computeMarginPreview({ ...common, side: "long", baseUnits: 1, maxSlippageBps: 0 })).toEqual({
      available: false,
      reason: "invalid-input",
    });
  });
});

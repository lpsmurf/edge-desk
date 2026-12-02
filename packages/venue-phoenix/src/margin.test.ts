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
  it("1 SOL short at 25× needs 6 USD initial margin and liquidates above the mark", () => {
    const r = computeMarginPreview({
      calculator,
      subaccount,
      symbol: "SOL",
      side: "short",
      baseUnits: 1,
      now,
    });
    if (!r.available) throw new Error(r.reason);
    expect(r.baseLots).toBe("100");
    expect(r.marginRequiredUsd).toBeCloseTo(6, 6);
    expect(r.markPriceUsd).toBe(150);
    expect(r.estLiquidationPriceUsd).not.toBeNull();
    expect(r.estLiquidationPriceUsd as number).toBeGreaterThan(150);
    expect(r.freeCollateralAfterUsd).toBeCloseTo(994, 6);
    expect(r.computedAt).toBe(now.toISOString());
  });

  it("a small long has no liquidation price; a large one liquidates below the mark", () => {
    const small = computeMarginPreview({
      calculator,
      subaccount,
      symbol: "SOL",
      side: "long",
      baseUnits: "2.5",
      now,
    });
    if (!small.available) throw new Error(small.reason);
    expect(small.estLiquidationPriceUsd).toBeNull(); // 375 USD long on 1,000 USD collateral
    const r = computeMarginPreview({
      calculator,
      subaccount,
      symbol: "SOL",
      side: "long",
      baseUnits: 100,
      now,
    });
    if (!r.available) throw new Error(r.reason);
    expect(r.estLiquidationPriceUsd as number).toBeGreaterThan(130);
    expect(r.estLiquidationPriceUsd as number).toBeLessThan(150);
  });

  it("no subaccount means zero collateral", () => {
    const empty = computeMarginPreview({
      calculator,
      subaccount: undefined,
      symbol: "SOL",
      side: "long",
      baseUnits: 1,
      now,
    });
    if (!empty.available) throw new Error(empty.reason);
    expect(empty.freeCollateralAfterUsd).toBeLessThan(0);
  });

  it("reports unavailable for unknown symbols and sizes below one lot", () => {
    expect(
      computeMarginPreview({ calculator, subaccount, symbol: "BTC", side: "long", baseUnits: 1 }),
    ).toEqual({
      available: false,
      reason: "unknown-symbol: BTC",
    });
    const tiny = computeMarginPreview({
      calculator,
      subaccount,
      symbol: "SOL",
      side: "long",
      baseUnits: "0.001",
    });
    expect(tiny.available).toBe(false);
  });
});

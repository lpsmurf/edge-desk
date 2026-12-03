import type { Idea } from "@edge-desk/core";
import { describe, expect, it } from "vitest";
import { hedgePlanForIdea } from "./hedge-from-idea";

const NOW = Date.parse("2026-12-03T00:00:00Z");
const at = new Date(NOW).toISOString();

const idea = (over: Partial<Idea> = {}, S = 70, K = 70, tau = 1800): Idea => ({
  id: "i1",
  marketTicker: "WXSOL60M-26DEC030100-60",
  outcome: "Up",
  side: "buy",
  price: 0.5,
  fairProbability: 0.55,
  grossEdge: 0.05,
  fees: { worldProtocol: 0, worldPlatform: 0, slippage: 0, total: 0, unverified: [] },
  netEdge: 0.05,
  suggestedStakeCash: 10,
  kellyFraction: 0.01,
  dataMode: "live",
  actionable: true,
  reason: "ok",
  inputs: [
    { value: S, source: "phoenix", fetchedAt: at, label: "Phoenix SOL mark (USD)" },
    { value: K, source: "world", fetchedAt: at, label: "World open price (USD)", static: true },
    {
      value: 0.6,
      source: "model",
      fetchedAt: at,
      label: "Realized vol, last 120 closed 1m candles, annualized",
    },
    { value: tau, source: "model", fetchedAt: at, label: "Seconds to close" },
  ],
  createdAt: at,
  ...over,
});

describe("hedgePlanForIdea", () => {
  it("hedges an Up position with a short, rounded to the SOL lot", () => {
    const plan = hedgePlanForIdea(idea(), NOW);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.request).toMatchObject({ symbol: "SOL", side: "short", maxSlippageBps: 50 });
    expect(Math.round(plan.request.baseUnits * 100) / 100).toBe(plan.request.baseUnits);
    expect(plan.contracts).toBe(20);
    expect(plan.hedge.notionalToStake).not.toBeNull();
  });
  it("hedges Down with a long", () => {
    const plan = hedgePlanForIdea(idea({ outcome: "Down" }), NOW);
    expect(plan.ok && plan.request.side).toBe("long");
  });
  it("flags a near-expiry, at-the-money hedge as unstable", () => {
    const plan = hedgePlanForIdea(idea({}, 70, 70, 200), NOW);
    expect(plan.ok && plan.hedge.unstable).toBe(true);
  });
  it("blocks fixture ideas", () => {
    const plan = hedgePlanForIdea(idea({ dataMode: "fixture" }), NOW);
    expect(plan).toMatchObject({ ok: false, reason: expect.stringMatching(/Fixture/) });
  });
  it("explains a hedge below one lot", () => {
    const plan = hedgePlanForIdea(idea({ suggestedStakeCash: 0.001 }), NOW);
    expect(plan).toMatchObject({ ok: false, reason: expect.stringMatching(/below one Phoenix lot/) });
  });
  it("needs the model inputs and a known market", () => {
    expect(hedgePlanForIdea(idea({ inputs: [] }), NOW).ok).toBe(false);
    const doge = idea();
    doge.inputs = doge.inputs.map((i) =>
      i.source === "phoenix" ? { ...i, label: "Phoenix DOGE mark (USD)" } : i,
    );
    expect(hedgePlanForIdea(doge, NOW)).toMatchObject({ ok: false, reason: expect.stringMatching(/DOGE/) });
  });
});

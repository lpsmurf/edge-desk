import { buildIdeas, type Market } from "@edge-desk/core";
import { describe, expect, it } from "vitest";
import { envelopeErrors } from "./schema.js";

const NOW = Date.parse("2026-12-02T18:20:00Z");
const market: Market = {
  ticker: "T",
  seriesTicker: "S",
  variant: "updown",
  asset: "BTC",
  windowMinutes: 60,
  openTime: "2026-12-02T18:00:00.000Z",
  closeTime: "2026-12-02T19:00:00.000Z",
  openPriceUsd: 67_600,
  outcomes: [{ name: "YES", mint: "Y" }],
  status: "active",
};
const ideas = buildIdeas({
  market,
  quotes: [],
  fairValue: null,
  nowMs: NOW,
  params: {
    platformFeeScale: 0,
    slippagePerContract: 0,
    bankroll: 1,
    maxStake: 1,
    maxBankrollShare: 1,
    dataMode: "fixture",
  },
});

describe("envelopeErrors", () => {
  const env = { dataMode: "fixture", generatedAt: new Date(NOW).toISOString(), notes: ["n"], ideas };
  it("accepts a fixture envelope whose ideas are fixture-data", () => {
    expect(envelopeErrors(env)).toEqual([]);
    expect(ideas.every((i) => i.reason === "fixture-data" && !i.actionable)).toBe(true);
  });
  it("rejects a bare array, bad mode, and mixed modes", () => {
    expect(envelopeErrors(ideas)).not.toEqual([]);
    expect(envelopeErrors({ ...env, dataMode: "x" })).not.toEqual([]);
    expect(envelopeErrors({ ...env, dataMode: "live" })).not.toEqual([]);
  });
});

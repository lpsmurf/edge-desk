import type { Evaluation, Idea } from "@edge-desk/core";
import { describe, expect, it } from "vitest";
import { evaluationText, ideaRow } from "./format.js";

const base = {
  id: "X:YES:buy",
  price: 0.5,
  fairProbability: 0.6,
  netEdge: 0.1,
  actionable: true,
  reason: "ok",
  fees: { unverified: [] as string[] },
  inputs: [
    { source: "phoenix", fetchedAt: "2026-12-02T00:00:00.000Z" },
    { source: "world", fetchedAt: "2026-12-02T00:00:05.000Z" },
    { source: "world", fetchedAt: "2026-12-01T00:00:00.000Z", static: true },
  ],
} as unknown as Idea;
const now = Date.parse("2026-12-02T00:00:10.000Z");

describe("ideaRow", () => {
  it("shows input ages", () => {
    const r = ideaRow(base, now);
    expect(r).toContain("phx 10s");
    expect(r).toContain("world 5s");
    expect(r).not.toContain("⚠");
  });
  it("warns on unverified fees", () => {
    const i = { ...base, fees: { unverified: ["worldProtocol"] } } as unknown as Idea;
    expect(ideaRow(i, now)).toContain("⚠ unverified fees: worldProtocol");
  });
});

describe("evaluationText barrier block", () => {
  it("shows effective extreme, bridged extreme and bridge window", () => {
    const e = {
      ticker: "T",
      verdict: "not-actionable",
      reasons: [],
      fair: {
        yes: 0.3,
        no: 0.7,
        method: "barrier-touch",
        model: "m",
        nearZero: false,
        inputs: {
          S: 80000,
          B: 70000,
          direction: "low",
          tauSec: 86400,
          windowEnd: "2027-01-01T00:00:00.000Z",
          sigmaAnnual: 0.5,
          volWindow: "w",
          ytdExtremeUsd: 74500,
          ytdSource: "src",
          ytdObservedAt: "2026-12-03T00:00:00.000Z",
          bridgedExtremeUsd: 73000,
          effectiveExtremeUsd: 73000,
          bridge: { source: "phoenix", bars: 90, fromMs: 0, toMs: 5_400_000 },
        },
      },
      sides: { yes: null, no: null },
      best: null,
      suggestedStakeUsd: 0,
      inputs: [],
      assumptions: [],
    } as unknown as Evaluation;
    const t = evaluationText(e).join("\n");
    expect(t).toContain("YTD low $74500 USD");
    expect(t).toContain("effective low used by model $73000 USD");
    expect(t).toContain("bridged low $73000 USD");
    expect(t).toContain("phoenix, 90 bars, 1970-01-01T00:00:00.000Z to 1970-01-01T01:30:00.000Z");
  });
});

import type { Idea } from "@edge-desk/core";
import { describe, expect, it } from "vitest";
import { createHandlers, isSolanaAddress } from "./handlers.js";

const idea = (over: Partial<Idea>): Idea =>
  ({
    id: "T:YES:buy",
    marketTicker: "T",
    outcome: "YES",
    side: "buy",
    price: 0.5,
    fairProbability: 0.6,
    grossEdge: 0.1,
    fees: { total: 0 },
    netEdge: 0.1,
    suggestedStakeCash: 10,
    kellyFraction: 0.01,
    dataMode: "live",
    actionable: true,
    reason: "ok",
    inputs: [],
    createdAt: "2026-12-02T00:00:00.000Z",
    ...over,
  }) as Idea;

const ideas = [
  idea({ id: "A", netEdge: 0.1 }),
  idea({ id: "B", netEdge: 0.03, actionable: false, reason: "stale_data" as Idea["reason"] }),
  idea({ id: "C", netEdge: null }),
];
const env = (dataMode: "live" | "fixture") => async () => ({
  dataMode,
  generatedAt: "2026-12-02T00:00:00.000Z",
  notes: ["n"],
  coverage: { series: ["S"], ok: ["S"], failed: [] },
  errors: [],
  ideas: ideas.map((i) => ({ ...i, dataMode })),
});

describe("handlers", () => {
  it("listIdeas filters and limits", async () => {
    const h = createHandlers(env("live"));
    expect((await h.listIdeas()).count).toBe(3);
    expect((await h.listIdeas({ actionableOnly: true })).ideas.map((i) => i.id)).toEqual(["A", "C"]);
    expect((await h.listIdeas({ minNetEdge: 0.05 })).ideas.map((i) => i.id)).toEqual(["A"]);
    const r = await h.listIdeas({ limit: 1 });
    expect(r.ideas).toHaveLength(1);
    expect(r.dataMode).toBe("live");
    expect(r.generatedAt).toBeTruthy();
  });

  it("explainIdea returns the idea or throws on unknown id", async () => {
    const h = createHandlers(env("live"));
    expect((await h.explainIdea({ id: "B" })).idea.id).toBe("B");
    await expect(h.explainIdea({ id: "nope" })).rejects.toThrow(/no idea/);
  });

  it("prepareTicket refuses fixture and non-actionable ideas", async () => {
    const fx = createHandlers(env("fixture"));
    expect(await fx.prepareTicket({ id: "A" })).toMatchObject({ status: "refused", dataMode: "fixture" });
    const live = createHandlers(env("live"));
    expect(await live.prepareTicket({ id: "B" })).toMatchObject({ status: "refused" });
    expect(await live.prepareTicket({ id: "A" })).toEqual({
      status: "unavailable",
      reason: "order builder lands in spec 003",
    });
  });

  it("prepareTicket phoenix stub and bad input", async () => {
    const h = createHandlers(env("live"));
    const p = { symbol: "SOL", side: "buy" as const, baseUnits: 1, authority: "x" };
    expect(await h.prepareTicket({ phoenix: p })).toMatchObject({ status: "unavailable" });
    expect(await h.prepareTicket({})).toMatchObject({ status: "refused" });
    expect(await h.prepareTicket({ id: "A", phoenix: p })).toMatchObject({ status: "refused" });
  });

  it("ledgerSummary is a stub", async () => {
    expect((await createHandlers(env("live")).ledgerSummary()).available).toBe(false);
  });
});

describe("isSolanaAddress", () => {
  it("accepts a real address", () => {
    expect(isSolanaAddress("11111111111111111111111111111111")).toBe(true);
    expect(isSolanaAddress("So11111111111111111111111111111111111111112")).toBe(true);
  });
  it("rejects hex, phrases, secret-key-length base58", () => {
    expect(isSolanaAddress("a".repeat(64))).toBe(false);
    expect(
      isSolanaAddress("abandon ability able about above absent absorb abstract absurd abuse access accident"),
    ).toBe(false);
    expect(isSolanaAddress("2".repeat(88))).toBe(false);
    expect(isSolanaAddress("0OIl".repeat(9))).toBe(false);
    expect(isSolanaAddress("")).toBe(false);
  });
});

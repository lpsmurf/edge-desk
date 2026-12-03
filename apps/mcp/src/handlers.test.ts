import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Idea } from "@edge-desk/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

  describe("ledgerSummary", () => {
    const point = (id: string, pYes: number, outcomeUp: boolean) => ({
      v: 1,
      type: "calibration-point",
      ts: "2026-12-02T00:00:00.000Z",
      source: "phoenix",
      id,
      asset: "BTC",
      lengthMin: 15,
      windowStart: "2026-12-02T00:00:00.000Z",
      windowClose: "2026-12-02T00:15:00.000Z",
      evaluatedAt: "2026-12-02T00:10:00.000Z",
      pYes,
      S: 100,
      K: 100,
      sigma: 0.5,
      tauSec: 300,
      outcomeUp,
    });
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "edge-ledger-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("is unavailable with the create command when the ledger is missing", async () => {
      const h = createHandlers(env("live"), () => ({
        calibration: join(dir, "calibration.jsonl"),
        paper: join(dir, "ledger.jsonl"),
      }));
      const r = await h.ledgerSummary();
      expect(r.available).toBe(false);
      if (!r.available) {
        expect(r.reason).toContain("calibration.jsonl");
        expect(r.command).toBe("pnpm --filter @edge-desk/recorder calibrate");
      }
    });

    it("reports from the ledger file, skipping unreadable lines", async () => {
      const cal = join(dir, "calibration.jsonl");
      writeFileSync(
        cal,
        `${[point("a", 0.8, true), point("b", 0.3, false)].map((e) => JSON.stringify(e)).join("\n")}\nnot json\n`,
      );
      const h = createHandlers(env("live"), () => ({ calibration: cal, paper: join(dir, "none.jsonl") }));
      const r = await h.ledgerSummary();
      expect(r.available).toBe(true);
      if (r.available) {
        expect(r.summary.calibration.n).toBe(2);
        expect(r.skippedLines).toBe(1);
        expect(r.sources).toEqual([cal]);
        expect(r.report).toContain("Calibration (2 backtest points)");
      }
    });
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

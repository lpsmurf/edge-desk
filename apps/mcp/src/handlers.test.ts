import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Idea } from "@edge-desk/core";
import { PhoenixTimeoutError } from "@edge-desk/venue-phoenix";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHandlers, isSolanaAddress, type PhoenixBuilder } from "./handlers.js";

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

  it("prepareTicket phoenix bad input", async () => {
    const h = createHandlers(env("live"));
    const p = { symbol: "SOL", side: "buy" as const, baseUnits: 1, authority: "x" };
    expect(await h.prepareTicket({ phoenix: p })).toMatchObject({ status: "refused" });
    expect(await h.prepareTicket({})).toMatchObject({ status: "refused" });
    expect(await h.prepareTicket({ id: "A", phoenix: p })).toMatchObject({ status: "refused" });
  });

  describe("prepareTicket phoenix", () => {
    const authority = "11111111111111111111111111111111";
    const p = { symbol: "SOL", side: "sell" as const, baseUnits: 2, authority };
    const limits = { maxNotionalUsd: 1_000_000, maxSlippageBps: 100, ttlMs: 60_000 };
    const mk = (build: PhoenixBuilder) => createHandlers(env("live"), undefined, build, () => limits);

    it("rejects bad symbol, size and slippage before building", async () => {
      let calls = 0;
      const h = mk(async () => {
        calls++;
        throw new Error("no");
      });
      for (const bad of [
        { ...p, symbol: "sol" },
        { ...p, baseUnits: 0 },
        { ...p, baseUnits: Number.NaN },
        { ...p, maxSlippageBps: 0 },
        { ...p, maxSlippageBps: 101 },
        { ...p, maxSlippageBps: 1.5 },
      ]) {
        expect(await h.prepareTicket({ phoenix: bad })).toMatchObject({ status: "refused" });
      }
      expect(calls).toBe(0);
    });

    it("maps sell to short and passes decimal text", async () => {
      let seen: unknown;
      const h = mk(async (input) => {
        seen = input;
        throw new PhoenixTimeoutError("t", 1);
      });
      const r = await h.prepareTicket({ phoenix: { ...p, maxSlippageBps: 30 } });
      expect(seen).toEqual({ authority, symbol: "SOL", side: "short", baseUnits: "2", maxSlippageBps: 30 });
      expect(r).toMatchObject({ status: "unavailable" });
    });

    it("network failures are structured unavailable", async () => {
      const h = mk(async () => {
        throw new TypeError("fetch failed");
      });
      expect(await h.prepareTicket({ phoenix: p })).toMatchObject({ status: "unavailable" });
    });

    it("returns unavailable when the built bytes fail the safety check", async () => {
      const h = mk(async () => ({
        order: {
          txBase64: "AAAA",
          summary: {
            symbol: "SOL",
            side: "short",
            baseUnits: 0.5, // $50 notional: under the $100 hard cap, so the byte check is what fails
            markPriceUsd: 100,
            oraclePriceUsd: 100,
            worstPriceUsd: 99.5,
            maxSlippageBps: 50,
            builtAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30_000).toISOString(),
            traderAccount: "nope",
          },
        } as never,
        margin: {} as never,
      }));
      expect(await h.prepareTicket({ phoenix: p })).toMatchObject({ status: "unavailable" });
    });

    it("refuses an order over the notional limit", async () => {
      const h = createHandlers(
        env("live"),
        undefined,
        async () => ({
          order: {
            txBase64: "AAAA",
            summary: {
              baseUnits: 2,
              markPriceUsd: 1e9,
              worstPriceUsd: 1e9,
              maxSlippageBps: 50,
              builtAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 30_000).toISOString(),
              traderAccount: "x",
            },
          } as never,
          margin: {} as never,
        }),
        () => limits,
      );
      expect(await h.prepareTicket({ phoenix: p })).toMatchObject({ status: "refused" });
    });

    /** A built SOL short; `over` changes the summary. */
    const builtShort =
      (over: Record<string, unknown> = {}): PhoenixBuilder =>
      async (input) => ({
        order: {
          txBase64: "AAAA",
          summary: {
            symbol: "SOL",
            side: "short",
            baseUnits: Number(input.baseUnits),
            markPriceUsd: 70,
            oraclePriceUsd: 70.05,
            worstPriceUsd: 69.65,
            maxSlippageBps: 50,
            builtAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30_000).toISOString(),
            traderAccount: "nope",
            ...over,
          },
        } as never,
        margin: {} as never,
      });

    it("refuses a sell above the price-independent size cap before building (audit A-1)", async () => {
      let calls = 0;
      const fakeLowMark = builtShort({ markPriceUsd: 0.07, oraclePriceUsd: 0.07, worstPriceUsd: 0.0696 });
      const h = createHandlers(
        env("live"),
        undefined,
        async (input, o) => {
          calls++;
          return fakeLowMark(input, o);
        },
        () => ({ ...limits, maxNotionalUsd: 100 }),
      );
      const r = await h.prepareTicket({ phoenix: { ...p, baseUnits: 600 } });
      expect(r).toMatchObject({ status: "refused", reason: expect.stringMatching(/5 SOL cap/) });
      expect(calls).toBe(0);
      // Even a raised notional limit never raises the hard cap.
      expect(await mk(fakeLowMark).prepareTicket({ phoenix: { ...p, baseUnits: 5.5 } })).toMatchObject({
        status: "refused",
        reason: expect.stringMatching(/5 SOL cap/),
      });
    });

    it("refuses when the mark is 5 % off the oracle or the oracle is missing (audit A-1)", async () => {
      expect(await mk(builtShort({ oraclePriceUsd: 73.7 })).prepareTicket({ phoenix: p })).toMatchObject({
        status: "refused",
        reason: expect.stringMatching(/differs from oracle/),
      });
      expect(await mk(builtShort({ oraclePriceUsd: undefined })).prepareTicket({ phoenix: p })).toMatchObject(
        { status: "refused", reason: expect.stringMatching(/oracle price is missing/) },
      );
    });

    it("a normal short passes the A-1 checks and reaches the byte check", async () => {
      // traderAccount "nope" fails the byte check after the limits: unavailable, not refused.
      expect(await mk(builtShort()).prepareTicket({ phoenix: { ...p, baseUnits: 1 } })).toMatchObject({
        status: "unavailable",
      });
    });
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
        expect(r.sources).toEqual(["calibration.jsonl"]);
        expect(r.report).not.toContain(dir);
        expect(r.report).toContain("Calibration (2 backtest points)");
      }
    });

    it("a ledger read error reports the file name and errno code, never the absolute path", async () => {
      // A path through a regular file fails with ENOTDIR (like <checkout>/AGENTS.md/ledger.jsonl).
      const file = join(dir, "AGENTS.md");
      writeFileSync(file, "x");
      const calBad = createHandlers(env("live"), () => ({
        calibration: join(file, "calibration.jsonl"),
        paper: join(dir, "ledger.jsonl"),
      }));
      const r1 = await calBad.ledgerSummary();
      expect(r1).toEqual({
        available: false,
        reason: "cannot read the ledger calibration.jsonl (ENOTDIR)",
        command: "pnpm --filter @edge-desk/recorder calibrate",
      });
      const cal = join(dir, "calibration.jsonl");
      writeFileSync(cal, `${JSON.stringify(point("a", 0.8, true))}\n`);
      const paperBad = createHandlers(env("live"), () => ({
        calibration: cal,
        paper: join(file, "ledger.jsonl"),
      }));
      const r2 = await paperBad.ledgerSummary();
      expect(r2).toMatchObject({ available: false, reason: "cannot read the ledger ledger.jsonl (ENOTDIR)" });
      expect(JSON.stringify([r1, r2])).not.toContain(dir);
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

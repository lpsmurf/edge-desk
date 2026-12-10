// Hosted handler options (spec 029 T004): random IDs, per-instance store bounds, the Polymarket and
// World switches, and the calibration-only ledger. Default (local) behaviour is covered by the other tests.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PhoenixReference } from "@edge-desk/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUDGET_FULL,
  createHandlers,
  defaultSportsReferenceSource,
  ENTRY_TOO_LARGE,
  EVALUATION_TTL_MS,
  FIXTURE_NOT_SERVED,
  type HandlerOptions,
  HOSTED_NO_PAPER_LEDGER,
  POLYMARKET_DISABLED,
  type ReferenceSource,
  type RetainedBudget,
} from "./handlers.js";
import { hostedSource, WORLD_LIVE_OFF } from "./http.js";

const fx = (name: string): Record<string, unknown> =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../../../packages/venue-world/fixtures/mcp/${name}.json`, import.meta.url)),
      "utf8",
    ),
  );

const NOW_MS = 1796313710 * 1000;
const world = () => ({
  market: fx("WXBTC60M-26DEC031600-60.market"),
  orderbook: fx("WXBTC60M-26DEC031600-60.orderbook"),
  read_at: new Date(NOW_MS - 1000).toISOString(),
  stakeUsd: 10,
});
const ref: ReferenceSource = async () =>
  ({ spotUsd: 54300, sigmaAnnual: 0.6, readAtMs: NOW_MS - 1000, source: "fake Phoenix" }) as PhoenixReference;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "edge-hosted-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const make = (options: HandlerOptions, source = async () => ({ dataMode: "fixture" }) as never) =>
  createHandlers(
    source,
    () => ({ calibration: join(dir, "calibration.jsonl"), paper: join(dir, "ledger.jsonl") }),
    undefined,
    undefined,
    ref,
    () => NOW_MS,
    { EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT: "0.01" },
    undefined,
    options,
  );

describe("hosted ids", () => {
  it("random mode: identical inputs get different unguessable IDs; the input hash is still returned", async () => {
    const h = make({ idMode: "random" });
    const a = await h.evaluateWorldMarket(world());
    const b = await h.evaluateWorldMarket(world());
    if (!a.ok || !b.ok) throw new Error("evaluate failed");
    expect(a.evaluationId).not.toBe(b.evaluationId);
    expect(a.evaluationId).toMatch(/^ev_[A-Za-z0-9_-]{22}$/);
    expect(a.inputHash).toBe(b.inputHash);
    const p = await h.prepareWorldOrder({ evaluationId: a.evaluationId });
    if (p.status !== "prepared") throw new Error(p.reason);
    expect(p.ticket.id).toMatch(/^wt_[A-Za-z0-9_-]{22}$/);
    // Same evaluation again: the same live ticket (one ticket per evaluation still holds).
    const again = await h.prepareWorldOrder({ evaluationId: a.evaluationId });
    expect(again.status === "prepared" && again.ticket.id).toBe(p.ticket.id);
  });

  it("hash mode (local default) keeps deterministic IDs", async () => {
    const h = make({});
    const a = await h.evaluateWorldMarket(world());
    const b = await h.evaluateWorldMarket(world());
    if (!a.ok || !b.ok) throw new Error("evaluate failed");
    expect(a.evaluationId).toBe(b.evaluationId);
    expect(a.evaluationId).toBe(`ev_${a.inputHash.slice(0, 16)}`);
  });

  it("separate instances (one per user) cannot use each other's evaluations or tickets", async () => {
    const alice = make({ idMode: "random" });
    const bob = make({ idMode: "random" });
    const a = await alice.evaluateWorldMarket(world());
    if (!a.ok) throw new Error(a.reason);
    const stolen = await bob.prepareWorldOrder({ evaluationId: a.evaluationId });
    expect(stolen.status).toBe("refused");
    const p = await alice.prepareWorldOrder({ evaluationId: a.evaluationId });
    if (p.status !== "prepared") throw new Error(p.reason);
    const check = await bob.checkWorldOrder({ ticketId: p.ticket.id, ...world() });
    expect(check.status === "refused" && check.reason).toMatch(/unknown ticket/);
  });

  it("maxEvaluations bounds the store: a flood evicts only that instance's oldest entries", async () => {
    const flooder = make({ idMode: "random", maxEvaluations: 3 });
    const other = make({ idMode: "random", maxEvaluations: 3 });
    const keep = await other.evaluateWorldMarket(world());
    const first = await flooder.evaluateWorldMarket(world());
    if (!keep.ok || !first.ok) throw new Error("evaluate failed");
    for (let i = 0; i < 5; i++) await flooder.evaluateWorldMarket(world());
    expect(flooder.getEvaluation(first.evaluationId)).toBeUndefined();
    expect(other.getEvaluation(keep.evaluationId)).toBeDefined();
  });

  it("maxTickets bounds open tickets per instance", async () => {
    const h = make({ idMode: "random", maxTickets: 1 });
    const a = await h.evaluateWorldMarket(world());
    const b = await h.evaluateWorldMarket(world());
    if (!a.ok || !b.ok) throw new Error("evaluate failed");
    expect((await h.prepareWorldOrder({ evaluationId: a.evaluationId })).status).toBe("prepared");
    const second = await h.prepareWorldOrder({ evaluationId: b.evaluationId });
    expect(second.status === "refused" && second.reason).toMatch(/too many open tickets/);
  });
});

describe("data terms switches", () => {
  it("SC-003: Polymarket off → no reference price and zero Polymarket requests (fetch spy)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("network must not be used");
    });
    const games = (
      JSON.parse(
        readFileSync(
          fileURLToPath(
            new URL("../../../packages/venue-world/fixtures/mcp/sports/world-games.json", import.meta.url),
          ),
          "utf8",
        ),
      ) as {
        events: {
          eventTicker: string;
          title: string;
          markets: { ticker: string; title: string; closeTime: number; yesMint: string; noMint: string }[];
        }[];
      }
    ).events;
    const event = games.find((e) => e.eventTicker === "WXNBA-26DEC07LACMIN");
    const own = event?.markets.find((m) => m.title === "LA Clippers");
    if (!event || !own) throw new Error("fixture missing");
    const now = Date.parse("2026-12-06T20:00:00Z");
    const h = createHandlers(
      async () => {
        throw new Error("no scan");
      },
      undefined,
      undefined,
      undefined,
      async () => {
        throw new Error("Phoenix must not be read for sports");
      },
      () => now,
      {},
      defaultSportsReferenceSource,
      { polymarketEnabled: false },
    );
    const r = await h.evaluateWorldMarket({
      market: {
        ticker: own.ticker,
        eventTicker: event.eventTicker,
        title: own.title,
        status: "active",
        marketType: "binary",
        openTime: own.closeTime - 7 * 86400,
        closeTime: own.closeTime,
        fractionalTradingEnabled: true,
        accounts: { CASH: { yesMint: own.yesMint, noMint: own.noMint } },
      },
      orderbook: {
        yesMint: own.yesMint,
        noMint: own.noMint,
        yes: { ts: now / 1000 - 1, slotId: 1, bid: 0.4, ask: 0.42, bidQty: 50, askQty: 50 },
        no: { ts: now / 1000 - 1, slotId: 1, bid: 0.55, ask: 0.58, bidQty: 50, askQty: 50 },
      },
      read_at: new Date(now - 1000).toISOString(),
      stakeUsd: 10,
      event,
    });
    if (!r.ok) throw new Error(r.reason);
    expect(r.evaluation.reasons[0]).toBe(`no reference price: ${POLYMARKET_DISABLED}`);
    expect(r.notes.join(" ")).not.toMatch(/Polymarket was read live/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("World live off: the hosted scan source never runs the scan (no World key use)", async () => {
    const scan = vi.fn(async () => ({ dataMode: "live" }) as never);
    const h = make({ liveIdeasOnly: true }, hostedSource(false, scan));
    await expect(h.listIdeas({})).rejects.toThrow(WORLD_LIVE_OFF);
    const t = await h.prepareTicket({ id: "A" }).catch((e: Error) => e.message);
    expect(t).toBe(WORLD_LIVE_OFF);
    expect(scan).not.toHaveBeenCalled();
  });

  it("liveIdeasOnly refuses fixture data", async () => {
    const h = make({ liveIdeasOnly: true });
    await expect(h.listIdeas({})).rejects.toThrow(FIXTURE_NOT_SERVED);
    await expect(h.explainIdea({ id: "x" })).rejects.toThrow(FIXTURE_NOT_SERVED);
  });
});

describe("ledger_summary on the hosted server", () => {
  it("reads the calibration ledger only and reports the paper ledger as not available", async () => {
    const line = JSON.stringify({
      kind: "calibration",
      v: 1,
      ts: "2026-12-01T00:00:00.000Z",
      ticker: "T",
      p: 0.6,
      outcome: 1,
    });
    writeFileSync(join(dir, "calibration.jsonl"), `${line}\n`);
    const without = await make({ calibrationOnly: true }).ledgerSummary();
    // A paper ledger exists but must not be read: its bad lines would show up as skipped.
    writeFileSync(join(dir, "ledger.jsonl"), "not json\nnot json either\n");
    const r = await make({ calibrationOnly: true }).ledgerSummary();
    if (!r.available || !without.available) throw new Error("ledger not available");
    expect(r.paper).toBe(HOSTED_NO_PAPER_LEDGER);
    expect(r.sources).toHaveLength(1);
    expect(r.skippedLines).toBe(without.skippedLines);
    const local = await make({}).ledgerSummary();
    expect(local.available && local.skippedLines).toBe(without.skippedLines + 2);
  });
});

describe("retained memory (hosted)", () => {
  const sized = (options: HandlerOptions, clock = { now: NOW_MS }) =>
    createHandlers(
      async () => ({ dataMode: "fixture" }) as never,
      undefined,
      undefined,
      undefined,
      ref,
      () => clock.now,
      { EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT: "0.01" },
      undefined,
      { idMode: "random", ...options },
    );

  it("a normal evaluation is well under the per-entry cap; an oversized one is refused and not stored", async () => {
    const budget: RetainedBudget = { maxBytes: 1e9, usedBytes: 0 };
    const h = sized({ maxEntryBytes: 64 * 1024, budget });
    const ok = await h.evaluateWorldMarket(world());
    if (!ok.ok) throw new Error(ok.reason);
    const one = budget.usedBytes;
    expect(one).toBeGreaterThan(0);
    expect(one).toBeLessThan(32 * 1024);
    // The World parser already caps strings (200 chars) and input (200k chars), so a real entry stays
    // small; the per-entry cap is the backstop: an entry over it is refused and nothing is kept.
    const tight = sized({ maxEntryBytes: Math.floor(one / 2), budget });
    const r = await tight.evaluateWorldMarket(world());
    expect(r.ok === false && r.reason).toBe(ENTRY_TOO_LARGE);
    expect(budget.usedBytes).toBe(one);
    expect(h.retainedBytes?.()).toBe(one);
  });

  it("the shared budget refuses beyond its cap, and dispose returns the bytes", async () => {
    const budget: RetainedBudget = { maxBytes: 0, usedBytes: 0 };
    const probe = sized({ budget: { maxBytes: 1e9, usedBytes: 0 } });
    const p = await probe.evaluateWorldMarket(world());
    if (!p.ok) throw new Error(p.reason);
    const per = probe.retainedBytes?.() ?? 0;
    (budget as { maxBytes: number }).maxBytes = per * 2;
    const alice = sized({ budget });
    const bob = sized({ budget });
    expect((await alice.evaluateWorldMarket(world())).ok).toBe(true);
    expect((await alice.evaluateWorldMarket(world())).ok).toBe(true);
    const full = await bob.evaluateWorldMarket(world());
    expect(full.ok === false && full.reason).toBe(BUDGET_FULL);
    alice.dispose?.();
    expect(budget.usedBytes).toBe(0);
    expect((await bob.evaluateWorldMarket(world())).ok).toBe(true);
  });

  it("sweep drops expired evaluations without waiting for the user's next call, and frees budget", async () => {
    const budget: RetainedBudget = { maxBytes: 1e9, usedBytes: 0 };
    const clock = { now: NOW_MS };
    const h = sized({ budget }, clock);
    const a = await h.evaluateWorldMarket(world());
    if (!a.ok) throw new Error(a.reason);
    expect(budget.usedBytes).toBeGreaterThan(0);
    clock.now += EVALUATION_TTL_MS + 1;
    h.sweep?.(clock.now);
    expect(budget.usedBytes).toBe(0);
    expect(h.getEvaluation(a.evaluationId, NOW_MS)).toBeUndefined();
  });
});

describe("disposed handlers", () => {
  it("store nothing after dispose, so no bytes are charged that could never be released", async () => {
    const h = make({ idMode: "random" });
    h.dispose?.();
    const r = await h.evaluateWorldMarket(world());
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toContain("were cleared");
    expect(h.retainedBytes?.()).toBe(0);
  });
});

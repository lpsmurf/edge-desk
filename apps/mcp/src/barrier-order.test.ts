// Spec 013: a barrier market through evaluate → prepare → check, with the Phoenix bridge re-run on check.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bridgeExtremes, type PhoenixReference } from "@edge-desk/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHandlers, type ReferenceSource } from "./handlers.js";

const fx = (name: string): Record<string, unknown> =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../../../packages/venue-world/fixtures/mcp/${name}.json`, import.meta.url)),
      "utf8",
    ),
  );

// Fixture book ts 1796313602; World data stays fresh for 300 s on this long-dated market.
const NOW_MS = 1796313710 * 1000;
const OBSERVED_AT_MS = NOW_MS - 3 * 3600_000;
const YTD = { kind: "low" as const, valueUsd: 74_500, source: "user-confirmed", observedAt: "" };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "edge-barrier-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function make() {
  const clock = { now: NOW_MS };
  /**
   * Fake Phoenix 1m candles over the bridge gap, folded by the real core bridgeExtremes: every minute
   * at `low`, one minute missing when !complete, none at all when `none`.
   */
  const phoenix = { low: 50_000, complete: true, none: false };
  const calls: { longVol?: boolean; bridgeFromMs?: number }[] = [];
  const ref: ReferenceSource = async (_asset, nowMs, opts) => {
    calls.push({ ...(opts ?? {}) });
    let bridge: ReturnType<typeof bridgeExtremes> | undefined;
    if (opts?.bridgeFromMs !== undefined) {
      const M = 60_000;
      const candles: { t: number; l: number; h: number }[] = [];
      if (!phoenix.none) {
        for (let t = Math.floor(opts.bridgeFromMs / M) * M; t <= nowMs; t += M) {
          candles.push({ t, l: phoenix.low, h: 53_000 });
        }
        if (!phoenix.complete && candles.length > 2) candles.splice(1, 1);
      }
      bridge = bridgeExtremes(candles, opts.bridgeFromMs, nowMs, "fake Phoenix 1m");
    }
    return {
      spotUsd: 51_987,
      sigmaAnnual: 0.5,
      readAtMs: clock.now - 1000,
      source: "fake Phoenix (14 d hourly)",
      volWindow: "14 d of closed 1h candles (336 hourly returns)",
      ...(bridge === undefined ? {} : { bridge }),
    } as PhoenixReference;
  };
  const h = createHandlers(
    async () => {
      throw new Error("no scan");
    },
    () => ({ calibration: join(dir, "calibration.jsonl"), paper: join(dir, "ledger.jsonl") }),
    undefined,
    undefined,
    ref,
    () => clock.now,
    { EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT: "0" },
  );
  return { h, clock, phoenix, calls };
}

const world = () => ({
  market: fx("WXBTCYR-26LOW-B45K.market"),
  orderbook: fx("WXBTCYR-26LOW-B45K.orderbook"),
  read_at: new Date(NOW_MS - 1000).toISOString(),
});
/** A just-read book for check_world_order (its 30 s pre-submit freshness limit). */
const freshWorld = (nowMs: number) => {
  const w = world();
  const ob = w.orderbook as { yes: { ts: number }; no: { ts: number } };
  ob.yes.ts = Math.floor(nowMs / 1000) - 1;
  ob.no.ts = Math.floor(nowMs / 1000) - 1;
  return { ...w, read_at: new Date(nowMs - 1000).toISOString() };
};
const ytd = () => ({ ...YTD, observedAt: new Date(OBSERVED_AT_MS).toISOString() });

describe("barrier market order flow (spec 013)", () => {
  it("evaluate → prepare → check: valid, with the YTD extreme and bridge carried through", async () => {
    const m = make();
    const r = await m.h.evaluateWorldMarket({
      ...world(),
      stakeUsd: 10,
      bankrollUsd: 1000,
      ytdExtreme: ytd(),
    });
    if (!r.ok) throw new Error(r.reason);
    expect(r.evaluation.verdict).toBe("edge-yes");
    expect(r.evaluation.suggestedStakeUsd).toBeGreaterThan(0);
    expect(m.calls[0]).toMatchObject({ longVol: true, bridgeFromMs: OBSERVED_AT_MS });
    const stored = m.h.getEvaluation(r.evaluationId);
    expect(stored?.ytdExtreme?.valueUsd).toBe(74_500);
    expect(stored?.bridge?.complete).toBe(true);

    const p = await m.h.prepareWorldOrder({ evaluationId: r.evaluationId });
    if (p.status !== "prepared") throw new Error(p.reason);
    expect(p.ticket.side).toBe("yes");

    m.clock.now += 2000;
    const c = await m.h.checkWorldOrder({ ticketId: p.ticket.id, ...freshWorld(m.clock.now) });
    if (c.status !== "valid") throw new Error(c.reason);
    // the re-check re-ran the bridge from the same YTD reading
    expect(m.calls[1]).toMatchObject({ longVol: true, bridgeFromMs: OBSERVED_AT_MS });
  });

  it("check refuses when the re-run bridge shows a touch since prepare", async () => {
    const m = make();
    const r = await m.h.evaluateWorldMarket({
      ...world(),
      stakeUsd: 10,
      bankrollUsd: 1000,
      ytdExtreme: ytd(),
    });
    if (!r.ok) throw new Error(r.reason);
    const p = await m.h.prepareWorldOrder({ evaluationId: r.evaluationId });
    if (p.status !== "prepared") throw new Error(p.reason);
    m.phoenix.low = 44_000;
    const c = await m.h.checkWorldOrder({ ticketId: p.ticket.id, ...freshWorld(m.clock.now) });
    expect(c.status === "refused" && c.reason).toMatch(/probably touched on Phoenix/);
  });

  it("check refuses when the re-run bridge is incomplete", async () => {
    const m = make();
    const r = await m.h.evaluateWorldMarket({
      ...world(),
      stakeUsd: 10,
      bankrollUsd: 1000,
      ytdExtreme: ytd(),
    });
    if (!r.ok) throw new Error(r.reason);
    const p = await m.h.prepareWorldOrder({ evaluationId: r.evaluationId });
    if (p.status !== "prepared") throw new Error(p.reason);
    m.phoenix.complete = false;
    const c = await m.h.checkWorldOrder({ ticketId: p.ticket.id, ...freshWorld(m.clock.now) });
    expect(c.status === "refused" && c.reason).toMatch(/stake withheld|incomplete/);
  });

  it("prepare refuses when the stake was withheld (bridge incomplete or near the barrier)", async () => {
    const m = make();
    m.phoenix.complete = false;
    const r = await m.h.evaluateWorldMarket({
      ...world(),
      stakeUsd: 10,
      bankrollUsd: 1000,
      ytdExtreme: ytd(),
    });
    if (!r.ok) throw new Error(r.reason);
    expect(r.evaluation.verdict).toBe("edge-yes");
    expect(r.evaluation.suggestedStakeUsd).toBe(0);
    const p = await m.h.prepareWorldOrder({ evaluationId: r.evaluationId });
    expect(p.status === "refused" && p.reason).toMatch(/stake withheld/);

    const near = make();
    near.phoenix.low = 45_200;
    const r2 = await near.h.evaluateWorldMarket({
      ...world(),
      stakeUsd: 10,
      bankrollUsd: 1000,
      ytdExtreme: ytd(),
    });
    if (!r2.ok) throw new Error(r2.reason);
    const p2 = await near.h.prepareWorldOrder({ evaluationId: r2.evaluationId });
    expect(p2.status === "refused" && p2.reason).toMatch(/within 1%/);
  });

  it("regression: zero candles over a 90 s gap withholds the stake; prepare and check refuse", async () => {
    const short = () => ({ ...YTD, observedAt: new Date(NOW_MS - 90_000).toISOString() });
    const m = make();
    m.phoenix.none = true;
    const r = await m.h.evaluateWorldMarket({
      ...world(),
      stakeUsd: 10,
      bankrollUsd: 1000,
      ytdExtreme: short(),
    });
    if (!r.ok) throw new Error(r.reason);
    expect(r.evaluation.suggestedStakeUsd).toBe(0);
    expect(r.evaluation.stakeWithheld?.[0]).toContain("unobserved");
    const p = await m.h.prepareWorldOrder({ evaluationId: r.evaluationId });
    expect(p.status === "refused" && p.reason).toMatch(/stake withheld/);

    // a ticket prepared while the candles were there is refused once they vanish at check time
    const ok = make();
    const r2 = await ok.h.evaluateWorldMarket({
      ...world(),
      stakeUsd: 10,
      bankrollUsd: 1000,
      ytdExtreme: short(),
    });
    if (!r2.ok) throw new Error(r2.reason);
    const p2 = await ok.h.prepareWorldOrder({ evaluationId: r2.evaluationId });
    if (p2.status !== "prepared") throw new Error(p2.reason);
    ok.phoenix.none = true;
    const c = await ok.h.checkWorldOrder({ ticketId: p2.ticket.id, ...freshWorld(ok.clock.now) });
    expect(c.status === "refused" && c.reason).toMatch(/stake withheld.*unobserved/);
  });

  it("prepare refuses a barrier evaluation without a YTD extreme", async () => {
    const m = make();
    const r = await m.h.evaluateWorldMarket({ ...world(), stakeUsd: 10, bankrollUsd: 1000 });
    if (!r.ok) throw new Error(r.reason);
    const p = await m.h.prepareWorldOrder({ evaluationId: r.evaluationId });
    expect(p.status === "refused" && p.reason).toMatch(/not-actionable|needs YTD extreme/);
  });
});

describe("fractional World markets (audit run-2)", () => {
  it("prepares a ticket for less than one contract instead of flooring it to zero", async () => {
    const m = make();
    const w = world();
    (w.market as Record<string, unknown>).fractionalTradingEnabled = true;
    // YES ask is about $0.2527, so a $0.20 stake buys about 0.79 of a contract.
    const r = await m.h.evaluateWorldMarket({ ...w, stakeUsd: 0.2, bankrollUsd: 1000, ytdExtreme: ytd() });
    if (!r.ok) throw new Error(r.reason);
    const stake = r.evaluation.suggestedStakeUsd;
    expect(stake).toBeGreaterThan(0);
    expect(stake).toBeLessThan(0.2527);
    const p = await m.h.prepareWorldOrder({ evaluationId: r.evaluationId });
    if (p.status !== "prepared") throw new Error(p.reason);
    expect(JSON.stringify(p.ticket)).toContain(`"sizeAtomicUsdc":"${Math.ceil(stake * 1e6 - 1e-6)}"`);
  });
});

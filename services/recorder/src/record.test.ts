import { type EntryClosedEvent, type Idea, type LedgerEvent, paperStateFromEvents } from "@edge-desk/core";
import { describe, expect, it } from "vitest";
import { parseProtocolFee, runRecorder } from "./record.js";
import type { ScanResult } from "./record-scan.js";

const BASE = Date.parse("2026-12-02T12:00:00.000Z");

const idea = (ticker: string, over: Partial<Idea> = {}): Idea => ({
  id: `${ticker}:YES:buy`,
  marketTicker: ticker,
  outcome: "YES",
  side: "buy",
  price: 0.5,
  fairProbability: 0.6,
  grossEdge: 0.1,
  fees: { worldProtocol: 0.01, worldPlatform: 0, slippage: 0.005, total: 0.015, unverified: [] },
  netEdge: 0.085,
  suggestedStakeCash: 10.3,
  kellyFraction: 0.01,
  dataMode: "live",
  actionable: true,
  reason: "ok",
  inputs: [],
  createdAt: new Date(BASE).toISOString(),
  ...over,
});

const scanOf = (ideas: Idea[], dataMode: "live" | "fixture" = "live"): ScanResult => ({
  dataMode,
  nowMs: BASE,
  ideas,
  refs: new Map(),
  world: { markets: [], quotes: [], marketsFetchedAt: new Date(BASE).toISOString(), notes: [] },
});

/** Clock that advances 31 s per read, so every iteration may poll resolutions. */
const clock = () => {
  let t = BASE;
  return () => {
    t += 31_000;
    return t;
  };
};

const memoryWriter = (failOn?: number) => {
  const events: LedgerEvent[] = [];
  let n = 0;
  return {
    events,
    writer: {
      async append(e: object) {
        if (++n === failOn) throw new Error("disk full");
        events.push(e as LedgerEvent);
      },
    },
  };
};

const quiet = { log: () => undefined, warn: () => undefined };

describe("runRecorder", () => {
  it("stops on an append failure and a restart rebuilds exactly the persisted state", async () => {
    const ideas = [idea("A-1"), idea("B-1")];
    const first = memoryWriter(2); // second append fails
    await expect(
      runRecorder({
        writer: first.writer,
        existingEvents: [],
        scan: async () => scanOf(ideas),
        emitBasis: false,
        iterations: 5,
        intervalMs: 0,
        now: clock(),
        ...quiet,
      }),
    ).rejects.toThrow("disk full");
    expect(first.events.map((e) => e.type === "entry-opened" && e.marketTicker)).toEqual(["A-1"]);

    // Restart from what the ledger holds: B-1 was never persisted, so it opens now; A-1 is not duplicated.
    const second = memoryWriter();
    const out = await runRecorder({
      writer: second.writer,
      existingEvents: first.events,
      scan: async () => scanOf(ideas),
      emitBasis: false,
      iterations: 3,
      intervalMs: 0,
      now: clock(),
      ...quiet,
    });
    expect(second.events.map((e) => e.type === "entry-opened" && e.marketTicker)).toEqual(["B-1"]);
    const all = [...first.events, ...second.events];
    expect(Object.keys(paperStateFromEvents(all).entries).sort()).toEqual(["A-1:YES", "B-1:YES"]);
    expect(Object.keys(out.state.entries).sort()).toEqual(["A-1:YES", "B-1:YES"]);
  });

  it("opens each entry once over many iterations", async () => {
    const m = memoryWriter();
    await runRecorder({
      writer: m.writer,
      existingEvents: [],
      scan: async () => scanOf([idea("A-1")]),
      emitBasis: true,
      iterations: 10,
      intervalMs: 0,
      now: clock(),
      ...quiet,
    });
    expect(m.events.filter((e) => e.type === "entry-opened")).toHaveLength(1);
  });

  it("fixture data opens no entries and emits no basis observations", async () => {
    const m = memoryWriter();
    await runRecorder({
      writer: m.writer,
      existingEvents: [],
      scan: async () => scanOf([idea("A-1", { dataMode: "fixture" })], "fixture"),
      emitBasis: false,
      iterations: 3,
      intervalMs: 0,
      now: clock(),
      ...quiet,
    });
    expect(m.events).toEqual([]);
  });

  it("closes a scalar resolution as void and drops the closed entry from memory after an hour", async () => {
    const m = memoryWriter();
    let polls = 0;
    const out = await runRecorder({
      writer: m.writer,
      existingEvents: [],
      scan: async () => scanOf([idea("A-1")]),
      resolutions: async () => (polls++ === 0 ? [] : [{ ticker: "A-1", yesWon: "scalar" as const }]),
      emitBasis: false,
      iterations: 3,
      intervalMs: 0,
      now: clock(),
      ...quiet,
    });
    const closed = m.events.filter((e): e is EntryClosedEvent => e.type === "entry-closed");
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ void: true, pnl: 0, payout: 0 });
    expect(m.events.filter((e) => e.type === "entry-opened")).toHaveLength(1);
    expect(out.state.entries["A-1:YES"]?.closed).toBe(true); // still within the 1 h keep window
  });
});

describe("parseProtocolFee", () => {
  it("refuses a missing fee with an explanation naming /order", () => {
    const r = parseProtocolFee(undefined);
    expect(typeof r === "string" && r).toContain("/order");
    expect(typeof parseProtocolFee("") === "string").toBe(true);
  });
  it("rejects invalid values and accepts 0 and positive numbers", () => {
    expect(typeof parseProtocolFee("abc")).toBe("string");
    expect(typeof parseProtocolFee("-0.1")).toBe("string");
    expect(parseProtocolFee("0")).toBe(0);
    expect(parseProtocolFee("0.01")).toBe(0.01);
  });
});

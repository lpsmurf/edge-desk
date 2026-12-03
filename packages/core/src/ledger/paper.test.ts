import { describe, expect, it } from "vitest";
import type { Idea } from "../types.js";
import type { EntryClosedEvent, EntryOpenedEvent } from "./events.js";
import {
  applyResolution,
  applyScan,
  emptyPaperState,
  openEntries,
  paperStateFromEvents,
  pruneClosed,
  voidStale,
} from "./paper.js";

const NOW = Date.parse("2026-12-02T12:00:00.000Z");

function idea(over: Partial<Idea> = {}): Idea {
  return {
    id: "BTC-1H:YES:buy",
    marketTicker: "BTC-1H",
    outcome: "YES",
    side: "buy",
    price: 0.5,
    fairProbability: 0.6,
    grossEdge: 0.1,
    fees: { worldProtocol: 0, worldPlatform: 0, slippage: 0.01, total: 0.01, unverified: [] },
    netEdge: 0.09,
    suggestedStakeCash: 51,
    kellyFraction: 0.05,
    dataMode: "live",
    actionable: true,
    reason: "ok",
    inputs: [],
    createdAt: "2026-12-02T12:00:00.000Z",
    ...over,
  };
}

describe("applyScan", () => {
  it("opens an entry at the ask with contracts = stake / (ask + fees)", () => {
    const { state, events } = applyScan(emptyPaperState(), [idea()], NOW);
    expect(events).toHaveLength(1);
    const e = events[0] as EntryOpenedEvent;
    expect(e).toMatchObject({ type: "entry-opened", price: 0.5, feePerContract: 0.01, source: "world" });
    expect(e.contracts).toBeCloseTo(100, 10);
    expect(e.ts).toBe("2026-12-02T12:00:00.000Z");
    expect(openEntries(state)).toHaveLength(1);
  });

  it("opens at most once per market:outcome across scans and within one scan", () => {
    const first = applyScan(emptyPaperState(), [idea(), idea()], NOW);
    expect(first.events).toHaveLength(1);
    let state = first.state;
    for (let i = 0; i < 10; i++) {
      const next = applyScan(state, [idea()], NOW + i * 5000);
      expect(next.events).toHaveLength(0);
      state = next.state;
    }
  });

  it("opens different outcomes of the same market separately", () => {
    const { events } = applyScan(
      emptyPaperState(),
      [idea(), idea({ outcome: "NO", id: "BTC-1H:NO:buy" })],
      NOW,
    );
    expect(events).toHaveLength(2);
  });

  it("never opens fixture-data ideas, even if flagged actionable", () => {
    const { state, events } = applyScan(emptyPaperState(), [idea({ dataMode: "fixture" })], NOW);
    expect(events).toHaveLength(0);
    expect(openEntries(state)).toHaveLength(0);
  });

  it("skips non-actionable ideas and ideas without an ask", () => {
    const { events } = applyScan(
      emptyPaperState(),
      [idea({ actionable: false }), idea({ outcome: "NO", price: null })],
      NOW,
    );
    expect(events).toHaveLength(0);
  });

  it("does not mutate the input state", () => {
    const s = emptyPaperState();
    applyScan(s, [idea()], NOW);
    expect(s.entries).toEqual({});
  });
});

describe("applyResolution", () => {
  const opened = () => applyScan(emptyPaperState(), [idea()], NOW).state;
  const res = (yesWon: boolean, mid: number | null) => ({
    marketTicker: "BTC-1H",
    yesWon,
    resolvedAt: "2026-12-02T13:00:00.000Z",
    lastMidBeforeClose: { YES: mid, NO: mid === null ? null : 1 - mid },
  });

  it("pays 1 on a win: PnL = (1 - 0.5 - 0.01) x 100 = 49, CLV = mid - price", () => {
    const { state, events } = applyResolution(opened(), res(true, 0.62));
    const e = events[0] as EntryClosedEvent;
    expect(events).toHaveLength(1);
    expect(e).toMatchObject({ payout: 1, void: false, resolvedBy: "live", ts: "2026-12-02T13:00:00.000Z" });
    expect(e.pnl).toBeCloseTo(49, 10);
    expect(e.clv).toBeCloseTo(0.12, 10);
    expect(openEntries(state)).toHaveLength(0);
  });

  it("pays 0 on a loss: PnL = -(0.5 + 0.01) x 100 = -51", () => {
    const e = applyResolution(opened(), res(false, 0.4)).events[0] as EntryClosedEvent;
    expect(e.payout).toBe(0);
    expect(e.pnl).toBeCloseTo(-51, 10);
    expect(e.clv).toBeCloseTo(-0.1, 10);
  });

  it("pays the NO outcome when YES loses", () => {
    const s = applyScan(emptyPaperState(), [idea({ outcome: "NO", id: "x" })], NOW).state;
    const e = applyResolution(s, res(false, 0.4)).events[0] as EntryClosedEvent;
    expect(e.payout).toBe(1);
    expect(e.clv).toBeCloseTo(0.6 - 0.5, 10);
  });

  it("CLV is null when the last mid is unknown", () => {
    expect((applyResolution(opened(), res(true, null)).events[0] as EntryClosedEvent).clv).toBeNull();
  });

  it("closes once, ignores other markets, keeps the key so it never reopens", () => {
    const once = applyResolution(opened(), res(true, 0.6));
    expect(applyResolution(once.state, res(true, 0.6)).events).toHaveLength(0);
    expect(applyResolution(opened(), { ...res(true, 0.6), marketTicker: "OTHER" }).events).toHaveLength(0);
    expect(applyScan(once.state, [idea()], NOW + 1000).events).toHaveLength(0);
  });

  it("records backfill when told so", () => {
    const e = applyResolution(opened(), { ...res(true, 0.6), resolvedBy: "backfill" })
      .events[0] as EntryClosedEvent;
    expect(e.resolvedBy).toBe("backfill");
  });
});

describe("voidStale", () => {
  const H = 3_600_000;
  const state = applyScan(emptyPaperState(), [idea()], NOW).state;

  it("keeps entries younger than 24 h", () => {
    expect(voidStale(state, NOW + 23 * H, 24 * H).events).toHaveLength(0);
  });

  it("voids entries at 24 h with zero pnl", () => {
    const { state: next, events } = voidStale(state, NOW + 24 * H, 24 * H);
    expect(events[0]).toMatchObject({
      type: "entry-closed",
      void: true,
      payout: 0,
      pnl: 0,
      clv: null,
      resolvedBy: "void-timeout",
    });
    expect(openEntries(next)).toHaveLength(0);
    expect(voidStale(next, NOW + 48 * H, 24 * H).events).toHaveLength(0);
  });

  it("defaults to 24 h", () => {
    expect(voidStale(state, NOW + 25 * H).events).toHaveLength(1);
  });
});

describe("paperStateFromEvents", () => {
  it("restores open and closed entries from events", () => {
    const o = applyScan(emptyPaperState(), [idea(), idea({ outcome: "NO", id: "n" })], NOW);
    const c = applyResolution(o.state, {
      marketTicker: "BTC-1H",
      yesWon: true,
      resolvedAt: "2026-12-02T13:00:00.000Z",
      lastMidBeforeClose: {},
    });
    const rebuilt = paperStateFromEvents([...o.events, ...c.events.slice(0, 1)]);
    expect(Object.keys(rebuilt.entries)).toHaveLength(2);
    expect(openEntries(rebuilt)).toHaveLength(1);
  });
});

describe("scalar resolution and pruning", () => {
  it("closes entries as void with zero pnl on a scalar redemption", () => {
    const s = applyScan(emptyPaperState(), [idea()], NOW).state;
    const e = applyResolution(s, {
      marketTicker: "BTC-1H",
      yesWon: "scalar",
      resolvedAt: "2026-12-02T13:00:00.000Z",
      lastMidBeforeClose: { YES: 0.6 },
    }).events[0] as EntryClosedEvent;
    expect(e).toMatchObject({ void: true, payout: 0, pnl: 0, clv: null });
  });

  it("prunes closed entries after the ttl, never open ones", () => {
    const o = applyScan(emptyPaperState(), [idea(), idea({ outcome: "NO", id: "n" })], NOW).state;
    const c = applyResolution(o, {
      marketTicker: "BTC-1H",
      yesWon: true,
      resolvedAt: "2026-12-02T13:00:00.000Z",
      lastMidBeforeClose: {},
    });
    const closeMs = Date.parse("2026-12-02T13:00:00.000Z");
    expect(Object.keys(pruneClosed(c.state, closeMs + 3_599_000).entries)).toHaveLength(2);
    expect(Object.keys(pruneClosed(c.state, closeMs + 3_600_000).entries)).toHaveLength(0);
    const open = applyScan(emptyPaperState(), [idea()], NOW).state;
    expect(Object.keys(pruneClosed(open, NOW + 10 * 3_600_000).entries)).toHaveLength(1);
    expect(
      Object.keys(
        pruneClosed(
          paperStateFromEvents(
            c.events.length
              ? [...applyScan(emptyPaperState(), [idea()], NOW).events, ...c.events.slice(0, 1)]
              : [],
          ),
          closeMs + 3_600_000,
        ).entries,
      ),
    ).toHaveLength(0);
  });
});

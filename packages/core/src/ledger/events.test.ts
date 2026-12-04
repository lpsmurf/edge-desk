import { describe, expect, it } from "vitest";
import { type LedgerEvent, parseLedger } from "./events.js";

const TS = "2026-12-02T12:00:00.000Z";

const calib: LedgerEvent = {
  v: 1,
  type: "calibration-point",
  ts: TS,
  source: "phoenix",
  asset: "BTC",
  lengthMin: 60,
  windowStart: "2026-12-01T10:00:00.000Z",
  windowClose: "2026-12-01T11:00:00.000Z",
  evaluatedAt: "2026-12-01T10:15:00.000Z",
  pYes: 0.61,
  S: 67_800,
  K: 67_600,
  sigma: 0.45,
  tauSec: 2_700,
  outcomeUp: true,
};
const opened: LedgerEvent = {
  v: 1,
  type: "entry-opened",
  ts: TS,
  source: "world",
  ideaId: "BTC-1H:YES:buy",
  marketTicker: "BTC-1H",
  outcome: "YES",
  price: 0.55,
  feePerContract: 0.01,
  contracts: 20,
};
const closed: LedgerEvent = {
  v: 1,
  type: "entry-closed",
  ts: TS,
  source: "world",
  ideaId: "BTC-1H:YES:buy",
  marketTicker: "BTC-1H",
  outcome: "YES",
  payout: 1,
  pnl: 8.8,
  clv: null,
  void: false,
  resolvedBy: "backfill",
};
const basis: LedgerEvent = {
  v: 1,
  type: "basis-observation",
  ts: TS,
  source: "phoenix",
  asset: "BTC",
  marketTicker: "BTC-1H",
  phoenixMark: 67_610,
  worldOpen: 67_600,
  diff: 10,
};

const line = (x: unknown) => JSON.stringify(x);

describe("parseLedger", () => {
  it("parses every v1 event type", () => {
    const text = `${[calib, opened, closed, basis].map(line).join("\n")}\n`;
    const r = parseLedger(text);
    expect(r.skipped).toEqual([]);
    expect(r.events).toEqual([calib, opened, closed, basis]);
  });

  it("empty input gives nothing", () => {
    expect(parseLedger("")).toEqual({ events: [], skipped: [] });
  });

  it("ignores blank and whitespace-only lines and CRLF endings", () => {
    const text = `\n${line(calib)}\r\n   \n\n${line(basis)}\r\n`;
    const r = parseLedger(text);
    expect(r.events).toEqual([calib, basis]);
    expect(r.skipped).toEqual([]);
  });

  it("skips malformed JSON in the middle and keeps the rest", () => {
    const text = `${line(calib)}\n{"v":1,"type":\n${line(opened)}\n`;
    const r = parseLedger(text);
    expect(r.events).toEqual([calib, opened]);
    expect(r.skipped).toEqual([{ line: 2, reason: "malformed JSON" }]);
  });

  it("skips a truncated final line (crash mid-write) and keeps every other entry", () => {
    const full = line(opened);
    const text = `${line(calib)}\n${line(basis)}\n${full.slice(0, full.length - 7)}`;
    const r = parseLedger(text);
    expect(r.events).toEqual([calib, basis]);
    expect(r.skipped).toEqual([{ line: 3, reason: "truncated final line" }]);
  });

  it("skips unknown types and versions", () => {
    const text = [
      line({ ...basis, type: "mystery" }),
      line({ ...basis, v: 2 }),
      line({ ...basis, v: undefined }),
      line(basis),
    ].join("\n");
    const r = parseLedger(text);
    expect(r.events).toEqual([basis]);
    expect(r.skipped).toEqual([
      { line: 1, reason: 'unknown type "mystery"' },
      { line: 2, reason: "unsupported version 2" },
      { line: 3, reason: "unsupported version undefined" },
    ]);
  });

  it("skips non-objects and events with missing or invalid fields", () => {
    const { pYes: _drop, ...noP } = calib as Extract<LedgerEvent, { type: "calibration-point" }>;
    const text = [
      "42",
      "[1,2]",
      "null",
      line(noP),
      line({ ...opened, ts: "yesterday" }),
      line({ ...opened, source: "rumour" }),
      line({ ...closed, resolvedBy: "guess" }),
      line({ ...closed, clv: "0.1" }),
      line({ ...closed, clv: 0.03 }),
    ].join("\n");
    const r = parseLedger(text);
    expect(r.events).toEqual([{ ...closed, clv: 0.03 }]);
    expect(r.skipped.map((s) => s.reason)).toEqual([
      "not a JSON object",
      "not a JSON object",
      "not a JSON object",
      "missing or invalid pYes",
      "missing or invalid ts",
      "missing or invalid source",
      "missing or invalid resolvedBy",
      "missing or invalid clv",
    ]);
  });

  it("does not mistake 'constructor' or other prototype keys for a type", () => {
    const r = parseLedger(line({ ...basis, type: "constructor" }));
    expect(r.events).toEqual([]);
    expect(r.skipped).toEqual([{ line: 1, reason: 'unknown type "constructor"' }]);
  });
});

describe("hostile input", () => {
  it("handles deeply nested values and long strings with bounded diagnostics", () => {
    const deep = `${"[".repeat(5000)}${"]".repeat(5000)}`;
    const lines = [
      `{"v":${deep},"type":"x"}`,
      `{"v":1,"type":${deep}}`,
      `{"v":1,"type":"${"a".repeat(100_000)}"}`,
      `{"v":{"a":{"b":1}},"type":"x"}`,
    ].join("\n");
    const { events, skipped } = parseLedger(lines);
    expect(events).toHaveLength(0);
    expect(skipped).toHaveLength(4);
    for (const s of skipped) expect(s.reason.length).toBeLessThanOrEqual(120);
  });

  it("accepts calibration points with or without an id, rejects a non-string id", () => {
    const base = { ...calib } as Record<string, unknown>;
    const text = [base, { ...base, id: "BTC:60:1:2" }, { ...base, id: 5 }]
      .map((e) => JSON.stringify(e))
      .join("\n");
    const { events, skipped } = parseLedger(text);
    expect(events).toHaveLength(2);
    expect(skipped).toEqual([{ line: 3, reason: "missing or invalid id" }]);
  });
});

describe("world-calibration event", () => {
  const ev: LedgerEvent = {
    v: 1,
    type: "world-calibration",
    ts: TS,
    source: "world",
    label: "recorded World quotes, 36 markets, 2026-12-02 to 2026-12-03",
    markets: 36,
    rowsScored: 432,
    smallSample: false,
    brierModel: 0.17,
    brierWorld: 0.13,
    tickers: "A,B",
    reportJson: "{}",
  };
  it("round-trips and rejects a missing field", () => {
    expect(parseLedger(`${JSON.stringify(ev)}\n`).events).toEqual([ev]);
    const { reportJson: _drop, ...bad } = ev as LedgerEvent & { reportJson: string };
    const r = parseLedger(`${JSON.stringify(bad)}\n`);
    expect(r.events).toEqual([]);
    expect(r.skipped[0]?.reason).toContain("reportJson");
  });
});

describe("world-mm-sim event", () => {
  const ev: LedgerEvent = {
    v: 1,
    type: "world-mm-sim",
    ts: TS,
    source: "world",
    label: "simulation, recorded World data, 36 markets, 2026-12-02 to 2026-12-03",
    fillRule: "cross",
    fillRuleLabel: "cross only (conservative)",
    paramsJson: "{}",
    markets: 36,
    dataFrom: "2026-12-02T06:04:59.000Z",
    dataTo: "2026-12-03T17:59:59.000Z",
    recordedFrom: "2026-12-03T18:46:18Z",
    recordedTo: null,
    captureShare: null,
    pnlUsd: -1.5,
    spreadCaptureUsd: 0.5,
    inventoryPnlUsd: -2,
    endInventorySum: 10,
    fills: 3,
    contracts: 30,
    maxInventory: 20,
    markoutUsd: -2,
    avgSpreadOurs: 0.12,
    avgSpreadWorld: null,
    peakSettlementLossUsd: 9,
    restingCollateralUsd: 12,
    tickers: "A,B",
    reportJson: "{}",
  };
  it("round-trips and rejects an unknown fill rule", () => {
    expect(parseLedger(`${JSON.stringify(ev)}\n`).events).toEqual([ev]);
    const r = parseLedger(`${JSON.stringify({ ...ev, fillRule: "guess" })}\n`);
    expect(r.events).toEqual([]);
    expect(r.skipped[0]?.reason).toContain("fillRule");
    const badIso = parseLedger(`${JSON.stringify({ ...ev, recordedFrom: "unknown" })}\n`);
    expect(badIso.skipped[0]?.reason).toContain("recordedFrom");
  });
});

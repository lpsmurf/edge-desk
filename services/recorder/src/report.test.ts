import { readFileSync } from "node:fs";
import { parseLedger, summarizeLedger } from "@edge-desk/core";
import { describe, expect, it } from "vitest";
import { formatReport } from "./report.js";

// Hand-computed from fixtures/ledger.jsonl (see comments).
const text = readFileSync(new URL("./fixtures/ledger.jsonl", import.meta.url), "utf8");
const { events, skipped } = parseLedger(text);
const s = summarizeLedger(events);

describe("report on the fixture ledger", () => {
  it("skips the garbage line and the truncated last line", () => {
    expect(skipped).toHaveLength(2);
    expect(events).toHaveLength(14);
  });

  it("calibration: brier (.04+.16+.09+.25)/4 = 0.135, log-loss -(ln.8+ln.6+ln.7+ln.5)/4", () => {
    expect(s.calibration.n).toBe(4);
    expect(s.calibration.brier).toBeCloseTo(0.135, 12);
    expect(s.calibration.logLoss).toBeCloseTo(
      -(Math.log(0.8) + Math.log(0.6) + Math.log(0.7) + Math.log(0.5)) / 4,
      12,
    );
    expect(s.calibration.table.filter((r) => r.count > 0).map((r) => r.lo)).toEqual([0.3, 0.5, 0.6, 0.8]);
  });

  it("entries: 4 opened = 1 open + 2 resolved + 1 void; 1 win of 2; pnl 49 - 21 = 28, mean 14; clv (.12 - .05)/2", () => {
    expect(s.entries).toMatchObject({
      opened: 4,
      open: 1,
      resolved: 2,
      void: 1,
      wins: 1,
      hitRate: 0.5,
      totalPnl: 28,
      meanPnl: 14,
      clvCount: 2,
    });
    expect(s.entries.meanClv).toBeCloseTo(0.035, 12);
  });

  it("basis: diffs 10, -4, 6 -> mean 4, mean abs 20/3, max 10; BTC mean 3, ETH mean 6", () => {
    expect(s.basis.n).toBe(3);
    expect(s.basis.meanDiff).toBeCloseTo(4, 12);
    expect(s.basis.meanAbsDiff).toBeCloseTo(20 / 3, 12);
    expect(s.basis.maxAbsDiff).toBe(10);
    expect(s.basis.byAsset).toEqual([
      { asset: "BTC", n: 2, meanDiff: 3 },
      { asset: "ETH", n: 1, meanDiff: 6 },
    ]);
  });

  it("formats the numbers", () => {
    const out = formatReport(s, skipped.length, "fixture");
    expect(out).toContain("brier 0.1350 (baseline 0.25)");
    expect(out).toContain("opened 4: open 1, resolved 2, void 1");
    expect(out).toContain("hit rate 50.0% (1/2 resolved");
    expect(out).toContain("total 28.00, mean per resolved entry 14.00");
    expect(out).toContain("mean CLV 0.0350");
    expect(out).toContain("Skipped 2 unreadable");
  });

  it("an empty ledger summarises to nulls, not NaN", () => {
    const e = summarizeLedger([]);
    expect(e.calibration.brier).toBeNull();
    expect(e.entries.hitRate).toBeNull();
    expect(e.basis.meanDiff).toBeNull();
  });
});

describe("calibration de-duplication", () => {
  it("counts a point with the same id once, keeps id-less points", () => {
    const first = events.find((e) => e.type === "calibration-point");
    if (first?.type !== "calibration-point") throw new Error("fixture has no calibration point");
    const a = { ...first, id: "BTC:60:1:2" };
    const sum = summarizeLedger([a, { ...a }, { ...a, id: "BTC:60:1:3" }, first, { ...first }]);
    expect(sum.calibration.n).toBe(4);
  });
});

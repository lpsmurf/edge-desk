import { describe, expect, it } from "vitest";
import { fairYes } from "../updown.js";
import { realizedVolAnnualized } from "../volatility.js";
import { type Candle1m, enumerateWindows, evaluateWindow, evaluationOffsets } from "./windows.js";

const MIN = 60_000;
const T0 = Date.parse("2026-12-01T09:00:00.000Z");
const START = Date.parse("2026-12-01T12:00:00.000Z");

/** Deterministic random-walk candles, one per minute from `from` for `n` minutes. */
function makeCandles(from: number, n: number, seed = 7): Candle1m[] {
  let state = seed >>> 0;
  const u = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const out: Candle1m[] = [];
  let price = 67_600;
  for (let i = 0; i < n; i++) {
    const o = price;
    const c = o * (1 + (u() - 0.5) * 0.002);
    const h = Math.max(o, c) * (1 + u() * 0.0005);
    const l = Math.min(o, c) * (1 - u() * 0.0005);
    out.push({ t: from + i * MIN, o, h, l, c, isFinal: true });
    price = c;
  }
  return out;
}

const candles = makeCandles(T0, 5 * 60); // 09:00 → 13:59
const avg = (c: Candle1m) => (c.o + c.h + c.l + c.c) / 4;
const at = (cs: Candle1m[], t: number) => cs.find((c) => c.t === t) as Candle1m;

describe("enumerateWindows", () => {
  it("aligns starts to UTC multiples of the length and keeps only full windows", () => {
    const from = Date.parse("2026-12-01T12:07:00.000Z");
    const to = Date.parse("2026-12-01T13:30:00.000Z");
    const w = enumerateWindows(from, to, 15);
    expect(w.map((x) => new Date(x.startMs).toISOString().slice(11, 16))).toEqual([
      "12:15",
      "12:30",
      "12:45",
      "13:00",
      "13:15",
    ]);
    expect(w.every((x) => x.closeMs - x.startMs === 15 * MIN)).toBe(true);
  });
  it("an aligned start is included; partial last window is not", () => {
    const w = enumerateWindows(START, START + 150 * MIN, 60);
    expect(w).toEqual([
      { startMs: START, closeMs: START + 60 * MIN },
      { startMs: START + 60 * MIN, closeMs: START + 120 * MIN },
    ]);
  });
  it("validates", () => {
    expect(() => enumerateWindows(0, 1, 0)).toThrow(RangeError);
    expect(() => enumerateWindows(Number.NaN, 1, 15)).toThrow(RangeError);
  });
});

describe("evaluationOffsets", () => {
  it("60 and 15 minute windows", () => {
    expect(evaluationOffsets(60)).toEqual([45, 30, 15, 5]);
    expect(evaluationOffsets(15)).toEqual([10, 5, 2]);
    expect(() => evaluationOffsets(30)).toThrow(RangeError);
  });
});

describe("evaluateWindow", () => {
  it("uses the documented candles and the core model functions", () => {
    const r = evaluateWindow({ candles, windowStartMs: START, lengthMin: 60, minutesBeforeClose: 45 });
    if ("skipped" in r) throw new Error(r.skipped);
    const E = START + 15 * MIN;
    const volCandles = candles.filter((c) => c.t >= E - 120 * MIN && c.t < E);
    expect(volCandles).toHaveLength(120);
    const sigma = realizedVolAnnualized(
      volCandles.map((c) => c.c),
      1,
    );
    const S = at(candles, E - MIN).c;
    const K = avg(at(candles, START - MIN));
    expect(r.S).toBe(S);
    expect(r.K).toBe(K);
    expect(r.sigma).toBe(sigma);
    expect(r.tauSec).toBe(2_700);
    expect(r.pYes).toBe(fairYes({ S, K, tauSec: 2_700, sigmaAnnual: sigma, twapSec: 60 }).pYes);
    expect(r.outcomeUp).toBe(avg(at(candles, START + 59 * MIN)) >= K);
  });

  it("has no lookahead: mutating every candle from the evaluation minute on leaves the prediction unchanged", () => {
    const cases = [
      ...evaluationOffsets(60).map((m) => ({ lengthMin: 60, m })),
      ...evaluationOffsets(15).map((m) => ({ lengthMin: 15, m })),
    ];
    for (const { lengthMin, m } of cases) {
      const E = START + (lengthMin - m) * MIN;
      const base = evaluateWindow({ candles, windowStartMs: START, lengthMin, minutesBeforeClose: m });
      if ("skipped" in base) throw new Error(base.skipped);
      const mutated = candles.map((c, i) =>
        c.t >= E ? { ...c, o: c.o * 1.3 + i, h: c.h * 1.4 + i, l: c.l * 1.2 + i, c: c.c * 0.7 + i } : c,
      );
      // Flip the realized outcome too, to be sure the future really changed.
      const settleIdx = mutated.findIndex((c) => c.t === START + (lengthMin - 1) * MIN);
      const settle = mutated[settleIdx] as Candle1m;
      const flip = base.outcomeUp ? 0.5 : 2;
      mutated[settleIdx] = {
        ...settle,
        o: base.K * flip,
        h: base.K * flip,
        l: base.K * flip,
        c: base.K * flip,
      };
      const after = evaluateWindow({
        candles: mutated,
        windowStartMs: START,
        lengthMin,
        minutesBeforeClose: m,
      });
      if ("skipped" in after) throw new Error(after.skipped);
      expect(after.pYes).toBe(base.pYes);
      expect(after.S).toBe(base.S);
      expect(after.K).toBe(base.K);
      expect(after.sigma).toBe(base.sigma);
      expect(after.outcomeUp).toBe(!base.outcomeUp);
    }
  });

  it("control: changing the last candle before the evaluation minute does change the prediction", () => {
    const E = START + 15 * MIN;
    const base = evaluateWindow({ candles, windowStartMs: START, lengthMin: 60, minutesBeforeClose: 45 });
    const mutated = candles.map((c) => (c.t === E - MIN ? { ...c, c: c.c * 1.001 } : c));
    const after = evaluateWindow({
      candles: mutated,
      windowStartMs: START,
      lengthMin: 60,
      minutesBeforeClose: 45,
    });
    if ("skipped" in base || "skipped" in after) throw new Error("unexpected skip");
    expect(after.pYes).not.toBe(base.pYes);
  });

  it("a gap anywhere in the required candles skips the window", () => {
    const E = START + 15 * MIN;
    for (const missing of [E - 120 * MIN, E - 30 * MIN, E - MIN, START - MIN, START + 59 * MIN]) {
      const gappy = candles.filter((c) => c.t !== missing);
      expect(
        evaluateWindow({ candles: gappy, windowStartMs: START, lengthMin: 60, minutesBeforeClose: 45 }),
      ).toEqual({ skipped: "missing-candle" });
    }
    // A gap outside the lookback and the window does not matter.
    const farGap = candles.filter((c) => c.t !== E - 121 * MIN);
    expect(
      "skipped" in
        evaluateWindow({ candles: farGap, windowStartMs: START, lengthMin: 60, minutesBeforeClose: 45 }),
    ).toBe(false);
  });

  it("history shorter than the lookback skips", () => {
    const short = candles.filter((c) => c.t >= START - 30 * MIN);
    expect(
      evaluateWindow({ candles: short, windowStartMs: START, lengthMin: 60, minutesBeforeClose: 45 }),
    ).toEqual({
      skipped: "missing-candle",
    });
  });

  it("a non-final or invalid candle skips", () => {
    const E = START + 15 * MIN;
    const notFinal = candles.map((c) => (c.t === E - MIN ? { ...c, isFinal: false } : c));
    expect(
      evaluateWindow({ candles: notFinal, windowStartMs: START, lengthMin: 60, minutesBeforeClose: 45 }),
    ).toEqual({ skipped: "not-final" });
    const zero = candles.map((c) => (c.t === E - 10 * MIN ? { ...c, c: 0 } : c));
    expect(
      evaluateWindow({ candles: zero, windowStartMs: START, lengthMin: 60, minutesBeforeClose: 45 }),
    ).toEqual({
      skipped: "invalid-price",
    });
  });

  it("K is the OHLC average of the pre-open candle, not the candle starting at the open", () => {
    const r = evaluateWindow({ candles, windowStartMs: START, lengthMin: 60, minutesBeforeClose: 45 });
    if ("skipped" in r) throw new Error(r.skipped);
    expect(r.K).toBe(avg(at(candles, START - MIN)));
    expect(r.K).not.toBe(avg(at(candles, START)));
    // Changing the candle that starts at the open leaves K unchanged; changing the pre-open one moves it.
    const openChanged = candles.map((c) => (c.t === START ? { ...c, o: c.o * 1.01, h: c.h * 1.01 } : c));
    const r2 = evaluateWindow({
      candles: openChanged,
      windowStartMs: START,
      lengthMin: 60,
      minutesBeforeClose: 45,
    });
    if ("skipped" in r2) throw new Error(r2.skipped);
    expect(r2.K).toBe(r.K);
    const preChanged = candles.map((c) => (c.t === START - MIN ? { ...c, c: c.c * 1.01 } : c));
    const r3 = evaluateWindow({
      candles: preChanged,
      windowStartMs: START,
      lengthMin: 60,
      minutesBeforeClose: 45,
    });
    if ("skipped" in r3) throw new Error(r3.skipped);
    expect(r3.K).not.toBe(r.K);
  });

  it("evaluation before the window opens skips", () => {
    expect(evaluateWindow({ candles, windowStartMs: START, lengthMin: 15, minutesBeforeClose: 16 })).toEqual({
      skipped: "open-not-known",
    });
    expect(evaluateWindow({ candles, windowStartMs: START, lengthMin: 15, minutesBeforeClose: 0 })).toEqual({
      skipped: "open-not-known",
    });
  });

  it("settlement tie goes up; a hair below goes down", () => {
    const open = at(candles, START - MIN); // K comes from the pre-open candle
    const settleT = START + 59 * MIN;
    const tie = candles.map((c) => (c.t === settleT ? { ...open, t: settleT } : c));
    const r = evaluateWindow({ candles: tie, windowStartMs: START, lengthMin: 60, minutesBeforeClose: 5 });
    if ("skipped" in r) throw new Error(r.skipped);
    expect(r.outcomeUp).toBe(true);
    const below = candles.map((c) => (c.t === settleT ? { ...open, t: settleT, c: open.c - 0.04 } : c));
    const r2 = evaluateWindow({ candles: below, windowStartMs: START, lengthMin: 60, minutesBeforeClose: 5 });
    if ("skipped" in r2) throw new Error(r2.skipped);
    expect(r2.outcomeUp).toBe(false);
  });
});

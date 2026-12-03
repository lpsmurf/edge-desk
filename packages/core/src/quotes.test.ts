import { describe, expect, it } from "vitest";
import { normCdf } from "./normal.js";
import { DEFAULT_QUOTE_PARAMS, normInv, QUOTE_MAX, QUOTE_MIN, suggestQuotes } from "./quotes.js";

const base = { fair: 0.5, sigmaAnnual: 0.4, tauSec: 1800, twapWindowSec: 60, inventory: 0 };

describe("normInv", () => {
  it("inverts normCdf", () => {
    for (const p of [1e-6, 0.01, 0.3, 0.5, 0.77, 0.999]) expect(normCdf(normInv(p))).toBeCloseTo(p, 10);
    expect(normInv(0)).toBe(Number.NEGATIVE_INFINITY);
    expect(normInv(1)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("suggestQuotes", () => {
  it("is symmetric around fair at zero inventory, NO = 1 − YES", () => {
    for (const fair of [0.5, 0.3, 0.72]) {
      const q = suggestQuotes({ ...base, fair });
      expect(q.quoting).toBe(true);
      const bid = q.yesBid as number;
      const ask = q.yesAsk as number;
      expect(fair - bid).toBeCloseTo(ask - fair, 4);
      expect(q.skew).toBe(0);
      expect(q.noBid).toBeCloseTo(1 - ask, 10);
      expect(q.noAsk).toBeCloseTo(1 - bid, 10);
      expect(q.bidSize).toBe(10);
      expect(q.askSize).toBe(10);
    }
  });

  it("half-spread = floor + k·φ(Φ⁻¹(fair))·√(Δt/T_eff); σ cancels", () => {
    const q = suggestQuotes(base);
    const eff = 1800 - 60 + 60 / 3;
    const expected = 0.01 + 0.4 * (Math.exp(0) / Math.sqrt(2 * Math.PI)) * Math.sqrt(300 / eff);
    expect(q.halfSpread).toBeCloseTo(expected, 10);
    expect(suggestQuotes({ ...base, sigmaAnnual: 1.2 }).halfSpread).toBeCloseTo(expected, 10);
    // near 50/50 the default spread is clearly tighter than World's ~29¢
    expect((q.yesAsk as number) - (q.yesBid as number)).toBeLessThan(0.2);
  });

  it("skews both quotes against the inventory", () => {
    const flat = suggestQuotes(base);
    const long = suggestQuotes({ ...base, inventory: 25 });
    const short = suggestQuotes({ ...base, inventory: -25 });
    expect(long.skew).toBeLessThan(0);
    expect(long.yesBid as number).toBeLessThan(flat.yesBid as number);
    expect(long.yesAsk as number).toBeLessThan(flat.yesAsk as number);
    expect(short.skew).toBeGreaterThan(0);
    expect(short.yesBid as number).toBeGreaterThan(flat.yesBid as number);
    expect(short.yesAsk as number).toBeGreaterThan(flat.yesAsk as number);
  });

  it("narrows toward 0 or 1, widens as τ approaches the TWAP window, stops inside it", () => {
    expect(suggestQuotes({ ...base, fair: 0.95 }).halfSpread).toBeLessThan(suggestQuotes(base).halfSpread);
    const h = [3300, 1800, 900, 600, 200, 61].map((tauSec) => suggestQuotes({ ...base, tauSec }).halfSpread);
    for (let i = 1; i < h.length; i++)
      expect(h[i] as number).toBeGreaterThanOrEqual((h[i - 1] as number) - 1e-12);
    expect(h[3] as number).toBeGreaterThan(h[0] as number);
    for (const tauSec of [60, 30, 0, -5]) {
      const q = suggestQuotes({ ...base, tauSec });
      expect(q.quoting).toBe(false);
      expect(q.yesBid).toBeNull();
      expect(q.yesAsk).toBeNull();
      expect(q.reasons.join(" ")).toMatch(/settlement window/);
    }
  });

  it("never crosses and stays in [0.01, 0.99] on a tick", () => {
    for (const fair of [0, 0.001, 0.02, 0.3, 0.5, 0.9, 0.995, 1]) {
      for (const inventory of [-50, -49, -10, 0, 10, 49, 50]) {
        for (const tauSec of [3600, 400, 61]) {
          for (const k of [0, 0.4, 3]) {
            const q = suggestQuotes({ ...base, fair, inventory, tauSec, params: { k } });
            for (const p of [q.yesBid, q.yesAsk]) {
              if (p === null) continue;
              expect(p).toBeGreaterThanOrEqual(QUOTE_MIN);
              expect(p).toBeLessThanOrEqual(QUOTE_MAX);
              expect(Math.abs(p * 1e4 - Math.round(p * 1e4))).toBeLessThan(1e-6);
            }
            if (q.yesBid !== null && q.yesAsk !== null) expect(q.yesAsk).toBeGreaterThan(q.yesBid);
          }
        }
      }
    }
  });

  it("respects the inventory limit: no side past it, sizes cut near it", () => {
    const atLong = suggestQuotes({ ...base, inventory: 50 });
    expect(atLong.yesBid).toBeNull();
    expect(atLong.noAsk).toBeNull();
    expect(atLong.yesAsk).not.toBeNull();
    expect(atLong.askSize).toBe(10);
    const atShort = suggestQuotes({ ...base, inventory: -50 });
    expect(atShort.yesAsk).toBeNull();
    expect(atShort.yesBid).not.toBeNull();
    const near = suggestQuotes({ ...base, inventory: 46 });
    expect(near.bidSize).toBe(4);
    expect(suggestQuotes({ ...base, inventory: 80 }).yesBid).toBeNull();
  });

  it("worst-case loss covers inventory plus one full fill per side; capital adds up", () => {
    const q = suggestQuotes(base);
    const bid = q.yesBid as number;
    const ask = q.yesAsk as number;
    // flat: worst is one side filling and settling against us
    expect(q.worstCaseLossUsd).toBeCloseTo(Math.max(10 * bid, 10 * (1 - ask)), 10);
    expect(q.capitalUsd).toBeCloseTo(10 * bid + 10 * (1 - ask), 10);
    const long = suggestQuotes({ ...base, inventory: 30 });
    // long 30 marked at 0.5, bid fills 10 more, settles NO
    expect(long.worstCaseLossUsd).toBeCloseTo(30 * 0.5 + 10 * (long.yesBid as number), 10);
    expect(DEFAULT_QUOTE_PARAMS.size).toBe(10);
  });

  it("drops a side the clamp would put on the wrong side of fair", () => {
    const low = suggestQuotes({ ...base, fair: 0.003 });
    expect(low.yesBid).toBeNull();
    expect(low.yesAsk as number).toBeGreaterThan(0.003);
    expect(low.reasons.join(" ")).toMatch(/price floor: no YES bid/);
    const high = suggestQuotes({ ...base, fair: 0.999 });
    expect(high.yesAsk).toBeNull();
    expect(high.yesBid as number).toBeLessThan(0.999);
    expect(high.reasons.join(" ")).toMatch(/price cap: no YES ask/);
    for (const fair of [0, 0.004, 0.02, 0.5, 0.98, 0.996, 1]) {
      const q = suggestQuotes({ ...base, fair });
      if (q.yesBid !== null) expect(q.yesBid).toBeLessThanOrEqual(fair);
      if (q.yesAsk !== null) expect(q.yesAsk).toBeGreaterThanOrEqual(fair);
    }
  });

  it("offers whole contracts only", () => {
    const q = suggestQuotes({ ...base, inventory: 45.5, params: { size: 7.9 } });
    expect(q.bidSize).toBe(4);
    expect(q.askSize).toBe(7);
  });

  it("rejects bad inputs", () => {
    expect(() => suggestQuotes({ ...base, fair: 1.2 })).toThrow(RangeError);
    expect(() => suggestQuotes({ ...base, sigmaAnnual: 0 })).toThrow(RangeError);
    expect(() => suggestQuotes({ ...base, params: { size: 0 } })).toThrow(RangeError);
  });
});

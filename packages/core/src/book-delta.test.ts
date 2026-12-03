import { describe, expect, it } from "vitest";
import { barrierTouch } from "./barrier.js";
import {
  adaptiveFiniteDifferenceDelta,
  type BookLineInput,
  barrierTouchDelta,
  bookExposure,
  bookHedge,
  bookLineDelta,
  finiteDifferenceDelta,
  HIGH_GAMMA_SEC,
  JUMP_RISK_WARNING,
  upDownPYes,
} from "./book-delta.js";
import { binaryDelta } from "./hedge.js";
import { normCdf } from "./normal.js";

// SC-001 recorded cases, fixed Phoenix inputs. Market fields from packages/venue-world/fixtures/mcp:
// WXBTC60M-26DEC031600-60: open_price 5457834959630552 (1e-11 USD), open 1796313600, close 1796317200, TWAP 60 s.
// WXBTCYR-26LOW-B45K: below $45,000 at any point during 2026 (window ends 1798761600), close 1798750800.
const NOW_SEC = 1796314200; // 2026-12-03 16:10 UTC: 50 min before the hourly close
const SPOT = 54_650;
const HOURLY = {
  K: 54_578.34959630552,
  openRef: 54_600, // Phoenix 1m close of the open minute
  closeSec: 1796317200,
  twapSec: 60,
  sigma: 0.5, // 120 min of 1m candles
};
const B45K = { B: 45_000, windowEndSec: 1798761600, closeSec: 1798750800, sigma: 0.5, ytdLow: 47_000 };

const hourlyInput = {
  S: SPOT,
  K: HOURLY.K,
  tauSec: HOURLY.closeSec - NOW_SEC,
  sigmaAnnual: HOURLY.sigma,
  twapSec: HOURLY.twapSec,
  basis: -(HOURLY.openRef - HOURLY.K), // S + basis = spot adjusted for the open-minute basis
};
const b45kInput = {
  direction: "low" as const,
  S: SPOT,
  B: B45K.B,
  tauSec: B45K.windowEndSec - NOW_SEC,
  sigmaAnnual: B45K.sigma,
  extremeSoFar: B45K.ytdLow,
};

const touchP =
  (input: typeof b45kInput) =>
  (S: number): number => {
    const r = barrierTouch({ ...input, S });
    if (!r.ok) throw new Error(r.error);
    return r.pYes;
  };
const rel = (a: number, b: number) => Math.abs(a / b - 1);

describe("SC-001: analytic vs finite-difference delta (±0.1% spot bump) within 1%", () => {
  it("hourly Up/Down WXBTC60M-26DEC031600-60 (with open-minute basis)", () => {
    const analytic = binaryDelta(hourlyInput).delta;
    const fd = finiteDifferenceDelta(upDownPYes(hourlyInput), SPOT);
    expect(analytic).toBeGreaterThan(0);
    expect(rel(analytic, fd)).toBeLessThan(0.01);
  });

  it("year barrier WXBTCYR-26LOW-B45K", () => {
    const r = barrierTouchDelta(b45kInput);
    if (!r.ok) throw new Error(r.error);
    const fd = finiteDifferenceDelta(touchP(b45kInput), SPOT);
    expect(r.method).toBe("analytic-barrier");
    expect(r.delta).toBeLessThan(0);
    expect(rel(r.delta, fd)).toBeLessThan(0.01);
  });

  it("upper barrier: positive delta, matches finite difference", () => {
    const up = { ...b45kInput, direction: "high" as const, B: 65_000, extremeSoFar: 60_000 };
    const r = barrierTouchDelta(up);
    if (!r.ok) throw new Error(r.error);
    expect(r.delta).toBeGreaterThan(0);
    expect(rel(r.delta, finiteDifferenceDelta(touchP(up), SPOT))).toBeLessThan(0.01);
  });

  it("discrete monitoring (shifted barrier) still matches finite difference", () => {
    const d = { ...b45kInput, monitoringIntervalSec: 3600 };
    const r = barrierTouchDelta(d);
    if (!r.ok) throw new Error(r.error);
    expect(rel(r.delta, finiteDifferenceDelta(touchP(d), SPOT))).toBeLessThan(0.01);
  });

  it("one periodic observation left: terminal digital derivative, matches a small-bump FD (review case)", () => {
    // S = B = 55000, σ 0.5, τ 601 s, Δt 600 s, one observation: the fixed ±0.1% bump was 3.39% low.
    for (const direction of ["low", "high"] as const) {
      const i = {
        direction,
        S: 55_000,
        B: 55_000,
        tauSec: 601,
        sigmaAnnual: 0.5,
        monitoringIntervalSec: 600,
        observationsRemaining: 1,
      };
      const r = barrierTouchDelta(i);
      if (!r.ok) throw new Error(r.error);
      expect(r.method).toBe("analytic-barrier");
      const p = (S: number) => {
        const t = barrierTouch({ ...i, S });
        if (!t.ok) throw new Error(t.error);
        return t.pYes;
      };
      const small = finiteDifferenceDelta(p, 55_000, 1e-6);
      expect(rel(r.delta, small)).toBeLessThan(0.01);
      expect(Math.sign(r.delta)).toBe(direction === "low" ? -1 : 1);
    }
  });

  it("zero volatility: delta 0", () => {
    const r = barrierTouchDelta({ ...b45kInput, sigmaAnnual: 0 });
    expect(r.ok && r.delta).toBe(0);
  });
});

const line = (over: Partial<BookLineInput> & Pick<BookLineInput, "model">): BookLineInput => ({
  id: "X",
  side: "yes",
  contracts: 10,
  timeToCloseSec: 3000,
  ...over,
});

describe("bookLineDelta", () => {
  it("NO = −YES", () => {
    const yes = bookLineDelta(line({ model: { kind: "updown", input: hourlyInput } }), SPOT);
    const no = bookLineDelta(line({ side: "no", model: { kind: "updown", input: hourlyInput } }), SPOT);
    expect(no.deltaBtc).toBe(-yes.deltaBtc);
    const by = bookLineDelta(line({ model: { kind: "barrier", input: b45kInput } }), SPOT);
    const bn = bookLineDelta(line({ side: "no", model: { kind: "barrier", input: b45kInput } }), SPOT);
    expect(bn.deltaBtc).toBe(-by.deltaBtc);
    expect(bn.deltaBtc).toBeGreaterThan(0);
  });

  it("contracts scale the delta; deltaUsd = deltaBtc × spot", () => {
    const one = bookLineDelta(line({ contracts: 1, model: { kind: "updown", input: hourlyInput } }), SPOT);
    const ten = bookLineDelta(line({ contracts: 10, model: { kind: "updown", input: hourlyInput } }), SPOT);
    expect(ten.deltaBtc).toBeCloseTo(10 * one.deltaBtc, 15);
    expect(ten.deltaUsd).toBeCloseTo(ten.deltaBtc * SPOT, 9);
  });

  it("generic priced model uses finite difference", () => {
    const l = bookLineDelta(line({ model: { kind: "priced", S: SPOT, pYes: (S) => S / 100_000 } }), SPOT);
    expect(l.method).toBe("finite-difference");
    expect(l.deltaPerContract).toBeCloseTo(1e-5, 12);
  });

  it("adaptive finite difference converges where the fixed bump is off, and refuses a step", () => {
    const p = (S: number) => normCdf((Math.log(S) - Math.log(55_000)) / 0.0023);
    const exact = Math.exp(0) / Math.sqrt(2 * Math.PI) / (55_000 * 0.0023);
    expect(rel(finiteDifferenceDelta(p, 55_000), exact)).toBeGreaterThan(0.01);
    expect(rel(adaptiveFiniteDifferenceDelta(p, 55_000), exact)).toBeLessThan(0.001);
    expect(() => adaptiveFiniteDifferenceDelta((S) => (S >= 55_000 ? 1 : 0), 55_000)).toThrow(/converge/);
  });

  it("stale and withheld lines: delta 0, flagged, excluded", () => {
    const st = bookLineDelta(line({ model: { kind: "stale", reason: "Phoenix 60 s old" } }), SPOT);
    expect(st).toMatchObject({ status: "stale", deltaBtc: 0, includedInHedge: false, flags: ["stale"] });
    const w = bookLineDelta(line({ model: { kind: "withheld", reason: "bridge incomplete" } }), SPOT);
    expect(w).toMatchObject({ status: "inputs-withheld", deltaBtc: 0, includedInHedge: false });
  });

  it("no eligible line: no hedge object", () => {
    const b = bookExposure([line({ model: { kind: "stale", reason: "old" } })], {
      spotUsd: SPOT,
      lotSize: 0.0001,
    });
    expect(b.hedge).toBeNull();
  });

  it("≤ 10 min to close or inside the TWAP window: high gamma, shown, excluded", () => {
    const near = bookLineDelta(
      line({
        timeToCloseSec: HIGH_GAMMA_SEC,
        model: { kind: "updown", input: { ...hourlyInput, tauSec: 600 } },
      }),
      SPOT,
    );
    expect(near.status).toBe("high-gamma");
    expect(near.includedInHedge).toBe(false);
    expect(near.deltaBtc).toBeGreaterThan(0);
    const twap = bookLineDelta(
      line({
        timeToCloseSec: 30,
        twapSec: 60,
        model: { kind: "updown", input: { ...hourlyInput, tauSec: 30 } },
      }),
      SPOT,
    );
    expect(twap.flags).toContain("high-gamma");
    const unknown = bookLineDelta(
      line({ timeToCloseSec: null, model: { kind: "updown", input: hourlyInput } }),
      SPOT,
    );
    expect(unknown.includedInHedge).toBe(false);
  });

  it("touched barriers have delta 0 and are flagged", () => {
    const t = bookLineDelta(
      line({ model: { kind: "barrier", input: { ...b45kInput, extremeSoFar: 44_000 } } }),
      SPOT,
    );
    expect(t.status).toBe("touched");
    expect(t.deltaBtc).toBe(0);
    expect(t.flags).toContain("touched");
    const p = bookLineDelta(
      line({ model: { kind: "touched", reason: "probably touched on Phoenix" } }),
      SPOT,
    );
    expect(p.status).toBe("touched");
    expect(p.includedInHedge).toBe(false);
  });

  it("non-crypto and unpriced lines are listed with zero delta", () => {
    const s = bookLineDelta(line({ model: { kind: "no-exposure", reason: "sports market" } }), SPOT);
    expect(s.status).toBe("no-exposure");
    expect(s.reason).toMatch(/no BTC exposure/);
    const u = bookLineDelta(line({ model: { kind: "unpriced", reason: "needs YTD extreme" } }), SPOT);
    expect(u.status).toBe("unpriced");
    expect(u.deltaBtc).toBe(0);
  });

  it("rejects non-positive contracts", () => {
    expect(() =>
      bookLineDelta(line({ contracts: 0, model: { kind: "updown", input: hourlyInput } }), SPOT),
    ).toThrow();
  });
});

describe("bookHedge", () => {
  const p = { spotUsd: SPOT, lotSize: 0.0001 };
  it("hedge = −net delta floored toward zero to the lot", () => {
    expect(bookHedge(0.01239, p)).toMatchObject({ side: "short", baseUnits: 0.0123 });
    expect(bookHedge(-0.01239, p)).toMatchObject({ side: "long", baseUnits: 0.0123 });
    expect(bookHedge(0.0003, p).baseUnits).toBe(0.0003);
  });
  it("below the minimum lot: no hedge needed", () => {
    const h = bookHedge(0.00009, p);
    expect(h.side).toBeNull();
    expect(h.reason).toMatch(/no hedge needed/);
    expect(bookHedge(0.0004, { ...p, minSize: 0.001 }).reason).toMatch(/no hedge needed/);
    expect(bookHedge(0, p).side).toBeNull();
  });
  it("caps at the ticket notional limit with a reason; refuses when the limit is below one lot", () => {
    const h = bookHedge(0.01, { ...p, maxNotionalUsd: 100 });
    expect(h.capped).toBe(true);
    expect(h.baseUnits).toBe(0.0018);
    expect(h.uncappedBaseUnits).toBe(0.01);
    expect(h.reason).toMatch(/capped/);
    const r = bookHedge(0.01, { ...p, maxNotionalUsd: 1 });
    expect(r.side).toBeNull();
    expect(r.reason).toMatch(/refused/);
  });
});

describe("bookExposure: two-position book (US1 scenario 1)", () => {
  it("hourly Up YES positive, B45K YES negative, net and hedge from hedgeable lines only", () => {
    const book = bookExposure(
      [
        line({
          id: "WXBTC60M-26DEC031600-60",
          contracts: 10,
          twapSec: 60,
          model: { kind: "updown", input: hourlyInput },
        }),
        line({
          id: "WXBTCYR-26LOW-B45K",
          contracts: 50,
          timeToCloseSec: B45K.closeSec - NOW_SEC,
          model: { kind: "barrier", input: b45kInput },
        }),
        line({
          id: "near",
          contracts: 5,
          timeToCloseSec: 120,
          model: { kind: "updown", input: { ...hourlyInput, tauSec: 120 } },
        }),
        line({ id: "sports", model: { kind: "no-exposure", reason: "sports market" } }),
      ],
      { spotUsd: SPOT, lotSize: 0.0001 },
    );
    const [up, low, near, sports] = book.lines;
    expect(up?.deltaBtc).toBeGreaterThan(0);
    expect(low?.deltaBtc).toBeLessThan(0);
    expect(near?.includedInHedge).toBe(false);
    expect(sports?.status).toBe("no-exposure");
    expect(book.hedgeableDeltaBtc).toBeCloseTo((up?.deltaBtc ?? 0) + (low?.deltaBtc ?? 0), 15);
    expect(book.netDeltaBtc).toBeCloseTo(book.hedgeableDeltaBtc + (near?.deltaBtc ?? 0), 15);
    expect(book.hedge?.side).toBe(book.hedgeableDeltaBtc > 0 ? "short" : "long");
    expect(book.warning).toBe(JUMP_RISK_WARNING);
  });
});

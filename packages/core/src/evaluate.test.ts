import { describe, expect, it } from "vitest";
import { barrierTouch } from "./barrier.js";
import {
  type EvaluateParams,
  evaluateWorldMarket,
  type PhoenixReference,
  type WorldEvalMarket,
  worldDataStaleReason,
} from "./evaluate.js";
import { fairYes } from "./updown.js";

// Live fixture WXBTC60M-26DEC031600-60 (packages/venue-world/fixtures/mcp), recorded 2026-12-03.
const BOOK_TS = 1796313708;
const CLOSE = 1796317200;
const OPEN = 54578.34959630552;
const NOW = BOOK_TS * 1000 + 2000;
const SRC = "World MCP (via PayBox), passed by agent";

const market = (over: Partial<WorldEvalMarket> = {}): WorldEvalMarket => ({
  ticker: "WXBTC60M-26DEC031600-60",
  kind: "updown",
  status: "active",
  openPriceUsd: OPEN,
  openPriceVerified: true,
  closeTimeSec: CLOSE,
  twapSeconds: 60,
  fractionalTrading: false,
  book: {
    yes: { bid: 0.4231729, ask: 0.71495507, bidQty: 13.988665, askQty: 13.988665, tsSec: BOOK_TS },
    no: { bid: 0.28498829, ask: 0.57681542, bidQty: 17.338765, askQty: 17.338765, tsSec: BOOK_TS },
  },
  readAtMs: NOW,
  source: SRC,
  ...over,
});
const ref = (over: Partial<PhoenixReference> = {}): PhoenixReference => ({
  spotUsd: 54700,
  sigmaAnnual: 0.6,
  readAtMs: NOW,
  source: "Phoenix mark",
  ...over,
});
const params = (over: Partial<EvaluateParams> = {}): EvaluateParams => ({ stakeUsd: 5, nowMs: NOW, ...over });

describe("evaluateWorldMarket on the live fixture", () => {
  it("matches the hand calculation (spot 54700, sigma 0.6, now = book ts + 2 s)", () => {
    const e = evaluateWorldMarket(market(), ref(), params());
    const tau = CLOSE - NOW / 1000; // 3490 s
    expect(tau).toBe(3490);
    const fy = fairYes({ S: 54700, K: OPEN, tauSec: tau, sigmaAnnual: 0.6, twapSec: 60 }).pYes;
    expect(fy).toBeCloseTo(0.6374, 3);
    expect(e.fair?.yes).toBe(fy);
    expect(e.fair?.no).toBe(1 - fy);

    // YES: $5 / 0.71495507 = 6.99 -> 6 whole contracts
    const yes = e.sides.yes;
    expect(yes?.fill.contracts).toBe(6);
    expect(yes?.fill.filledUsd).toBeCloseTo(6 * 0.71495507, 12);
    expect(yes?.price).toBeCloseTo(0.71495507, 12);
    expect(yes?.fees.total).toBe(0);
    expect(yes?.netEdgePerContract).toBeCloseTo(fy - 0.71495507, 12);
    expect(yes?.netEdgeUsd).toBeCloseTo(6 * (fy - 0.71495507), 12);

    // NO: $5 / 0.57681542 = 8.67 -> 8 whole contracts
    const no = e.sides.no;
    expect(no?.fill.contracts).toBe(8);
    expect(no?.fill.filledUsd).toBeCloseTo(8 * 0.57681542, 12);
    expect(no?.netEdgePerContract).toBeCloseTo(1 - fy - 0.57681542, 12);

    expect(e.best).toBe("yes");
    expect(e.verdict).toBe("no-edge");
    expect(e.suggestedStakeUsd).toBe(0);
  });

  it("walks fractionally when fractional trading is enabled", () => {
    const e = evaluateWorldMarket(market({ fractionalTrading: true }), ref(), params());
    expect(e.sides.yes?.fill.contracts).toBeCloseTo(5 / 0.71495507, 9);
    expect(e.sides.yes?.fill.filledUsd).toBeCloseTo(5, 9);
  });

  it("every input carries a source and an age", () => {
    const e = evaluateWorldMarket(market({ readAtMs: NOW - 1000 }), ref({ readAtMs: NOW - 3000 }), params());
    const names = e.inputs.map((i) => i.name);
    for (const n of ["World book ts", "World read_at", "open price", "Phoenix spot", "sigma (annual)"]) {
      expect(names).toContain(n);
    }
    for (const i of e.inputs) {
      expect(i.source.length).toBeGreaterThan(0);
      expect(Number.isFinite(i.ageMs)).toBe(true);
    }
    expect(e.inputs.find((i) => i.name === "World book ts")?.ageMs).toBe(2000);
    expect(e.inputs.find((i) => i.name === "World read_at")?.ageMs).toBe(1000);
    expect(e.inputs.find((i) => i.name === "Phoenix spot")?.ageMs).toBe(3000);
  });

  it("lists the protocol fee as unverified when undefined, and not when given", () => {
    const e = evaluateWorldMarket(market(), ref(), params());
    expect(e.sides.yes?.fees.unverified).toEqual(["worldProtocol"]);
    expect(e.reasons.join(" ")).toContain("unverified");
    expect(e.assumptions.join(" ")).toContain("protocol fee unverified");
    const f = evaluateWorldMarket(
      market(),
      ref(),
      params({ protocolFeePerContract: 0.01, platformFeeScale: 100 }),
    );
    const y = f.sides.yes;
    expect(y?.fees.unverified).toEqual([]);
    const platform = 0.1 * 0.71495507 * (1 - 0.71495507);
    expect(y?.fees.total).toBeCloseTo(0.01 + platform, 12);
    expect(y?.netEdgePerContract).toBeCloseTo((f.fair?.yes ?? 0) - 0.71495507 - 0.01 - platform, 12);
  });
});

describe("evaluateWorldMarket verdicts", () => {
  it("edge-yes with a stake capped by the stake and the filled amount", () => {
    const e = evaluateWorldMarket(
      market(),
      ref({ spotUsd: 55200 }),
      params({ bankrollUsd: 1000, protocolFeePerContract: 0 }),
    );
    expect(e.verdict).toBe("edge-yes");
    expect(e.best).toBe("yes");
    expect(e.suggestedStakeUsd).toBeGreaterThan(0);
    expect(e.suggestedStakeUsd).toBeLessThanOrEqual(5);
    expect(e.suggestedStakeUsd).toBeLessThanOrEqual(e.sides.yes?.fill.filledUsd ?? 0);
    expect(e.suggestedStakeUsd).toBeCloseTo(6 * 0.71495507, 12);
  });

  it("caps at the book when the stake is larger than the depth", () => {
    const e = evaluateWorldMarket(
      market(),
      ref({ spotUsd: 55200 }),
      params({ stakeUsd: 50, bankrollUsd: 1000 }),
    );
    const fill = e.sides.yes?.fill;
    expect(fill?.contracts).toBe(13);
    expect(fill?.unfilledUsd).toBeCloseTo(50 - 13 * 0.71495507, 9);
    expect(e.suggestedStakeUsd).toBeLessThanOrEqual(fill?.filledUsd ?? 0);
    expect(e.reasons.join(" ")).toContain("unfillable");
  });

  it("Kelly can size below the stake", () => {
    const e = evaluateWorldMarket(
      market(),
      ref({ spotUsd: 55200 }),
      params({ bankrollUsd: 10, protocolFeePerContract: 0 }),
    );
    expect(e.verdict).toBe("edge-yes");
    expect(e.suggestedStakeUsd).toBeGreaterThan(0);
    expect(e.suggestedStakeUsd).toBeLessThan(e.sides.yes?.fill.filledUsd ?? 0);
  });

  it("edge-no", () => {
    const e = evaluateWorldMarket(market(), ref({ spotUsd: 54000 }), params({ protocolFeePerContract: 0 }));
    expect(e.verdict).toBe("edge-no");
    expect(e.best).toBe("no");
    expect(e.suggestedStakeUsd).toBeGreaterThan(0);
    expect(e.suggestedStakeUsd).toBeLessThanOrEqual(e.sides.no?.fill.filledUsd ?? 0);
  });

  it("withholds the stake while the protocol fee is unverified (constitution III)", () => {
    const e = evaluateWorldMarket(market(), ref({ spotUsd: 55200 }), params({ bankrollUsd: 1000 }));
    expect(e.verdict).toBe("edge-yes");
    expect(e.suggestedStakeUsd).toBe(0);
    expect(e.reasons.join(" ")).toContain("stake withheld: fees unverified");
  });

  it("no-liquidity when neither side has an ask", () => {
    const empty = { bid: 0.4, ask: null, bidQty: 1, askQty: null, tsSec: BOOK_TS };
    const e = evaluateWorldMarket(market({ book: { yes: empty, no: null } }), ref(), params());
    expect(e.verdict).toBe("no-liquidity");
    expect(e.sides).toEqual({ yes: null, no: null });
    expect(e.suggestedStakeUsd).toBe(0);
  });

  it("one empty side is null but the other is still evaluated", () => {
    const e = evaluateWorldMarket(market({ book: { yes: market().book.yes, no: null } }), ref(), params());
    expect(e.sides.no).toBeNull();
    expect(e.best).toBe("yes");
  });

  it("stale by book ts even when read_at is fresh, still returns numbers", () => {
    const old = market().book;
    const book = {
      yes: old.yes && { ...old.yes, tsSec: BOOK_TS - 40 },
      no: old.no && { ...old.no, tsSec: BOOK_TS - 40 },
    };
    const e = evaluateWorldMarket(market({ book }), ref({ spotUsd: 55200 }), params());
    expect(e.verdict).toBe("stale");
    expect(e.fair).not.toBeNull();
    expect(e.sides.yes).not.toBeNull();
    expect(e.suggestedStakeUsd).toBe(0);
  });

  it("stale by read_at older than book ts", () => {
    const e = evaluateWorldMarket(market({ readAtMs: NOW - 31_000 }), ref(), params());
    expect(e.verdict).toBe("stale");
  });

  it("uses the 5 min World limit when more than an hour is left", () => {
    const m = { closeTimeSec: CLOSE + 3600, readAtMs: NOW - 60_000 };
    expect(evaluateWorldMarket(market(m), ref(), params()).verdict).not.toBe("stale");
    const old = { ...m, readAtMs: NOW - 301_000 };
    expect(evaluateWorldMarket(market(old), ref(), params()).verdict).toBe("stale");
  });

  it("stale reference when Phoenix is old", () => {
    const e = evaluateWorldMarket(market(), ref({ readAtMs: NOW - 11_000 }), params());
    expect(e.verdict).toBe("stale");
    expect(e.reasons.join(" ")).toContain("stale reference");
  });

  it("not-actionable inside the TWAP window", () => {
    const e = evaluateWorldMarket(market(), ref(), params({ nowMs: (CLOSE - 60) * 1000 }));
    expect(e.verdict).toBe("not-actionable");
    expect(e.reasons[0]).toContain("inside settlement window");
    expect(e.fair).toBeNull();
  });

  it("not-actionable when closed or past close", () => {
    expect(evaluateWorldMarket(market({ status: "closed" }), ref(), params()).verdict).toBe("not-actionable");
    expect(evaluateWorldMarket(market(), ref(), params({ nowMs: CLOSE * 1000 })).verdict).toBe(
      "not-actionable",
    );
  });

  it("not-actionable when the open price is missing", () => {
    const { openPriceUsd: _drop, ...rest } = market();
    const e = evaluateWorldMarket(rest, ref(), params());
    expect(e.verdict).toBe("not-actionable");
    expect(e.reasons[0]).toBe("missing input: open price");
  });

  it("unsupported for barrier and unrecognised markets, with no numbers", () => {
    const b = evaluateWorldMarket(market({ kind: "barrier-low" }), ref(), params());
    expect(b.verdict).toBe("unsupported");
    expect(b.reasons[0]).toContain("barrier rule not fully parsed");
    expect(b.fair).toBeNull();
    expect(b.sides).toEqual({ yes: null, no: null });
    const u = evaluateWorldMarket(
      market({ kind: "unsupported", unsupportedReason: "rules template not recognised" }),
      ref(),
      params(),
    );
    expect(u.verdict).toBe("unsupported");
    expect(u.reasons[0]).toContain("rules template not recognised");
  });

  it("is deterministic for the same inputs", () => {
    expect(evaluateWorldMarket(market(), ref(), params())).toEqual(
      evaluateWorldMarket(market(), ref(), params()),
    );
  });
});

describe("Codex review fixes", () => {
  it("a fresh NO quote does not make a stale YES quote fresh", () => {
    const m = market();
    const yes = m.book.yes ? { ...m.book.yes, tsSec: BOOK_TS - 301 } : null;
    const e = evaluateWorldMarket(
      market({ book: { yes, no: m.book.no } }),
      ref({ spotUsd: 55200 }),
      params({ bankrollUsd: 1000, protocolFeePerContract: 0 }),
    );
    expect(e.verdict).toBe("stale");
    expect(e.suggestedStakeUsd).toBe(0);
  });

  it("refuses when the settlement window is missing instead of assuming 60 s", () => {
    const { twapSeconds: _drop, ...rest } = market();
    const e = evaluateWorldMarket(
      rest as WorldEvalMarket,
      ref({ spotUsd: 55200 }),
      params({ protocolFeePerContract: 0 }),
    );
    expect(e.verdict).toBe("not-actionable");
    expect(e.reasons.join(" ")).toContain("settlement TWAP window");
  });

  it("rounds the Kelly stake down to whole contracts", () => {
    const e = evaluateWorldMarket(
      market(),
      ref({ spotUsd: 55200 }),
      params({ bankrollUsd: 1, protocolFeePerContract: 0 }),
    );
    expect(e.suggestedStakeUsd).toBe(0);
    expect(e.reasons.join(" ")).toContain("below one whole contract");
    const big = evaluateWorldMarket(
      market(),
      ref({ spotUsd: 55200 }),
      params({ bankrollUsd: 1000, protocolFeePerContract: 0 }),
    );
    const contracts = big.suggestedStakeUsd / 0.71495507;
    expect(Math.abs(contracts - Math.round(contracts))).toBeLessThan(1e-9);
  });
});

describe("not yet open", () => {
  it("is not actionable before the open time", () => {
    const e = evaluateWorldMarket(
      market({ openTimeSec: BOOK_TS + 10 }),
      ref({ spotUsd: 55200 }),
      params({ protocolFeePerContract: 0 }),
    );
    expect(e.verdict).toBe("not-actionable");
    expect(e.reasons.join(" ")).toContain("has not opened");
  });
});

describe("unfillable side", () => {
  it("a side that fills zero whole contracts cannot produce an edge", () => {
    const m = market();
    const yes = m.book.yes ? { ...m.book.yes, ask: 0.2, askQty: 0.5 } : null;
    const e = evaluateWorldMarket(
      market({ book: { yes, no: null } }),
      ref({ spotUsd: 55200 }),
      params({ stakeUsd: 10, protocolFeePerContract: 0 }),
    );
    expect(e.verdict).toBe("no-liquidity");
    expect(e.suggestedStakeUsd).toBe(0);
  });
});

describe("worldDataStaleReason", () => {
  it("applies the evaluate limits: 30 s near close, 300 s far, closed, TWAP window", () => {
    expect(worldDataStaleReason(market(), NOW)).toBeNull();
    // 3490 s to close (near): book ts + 30 s is fine, + 30.001 s is stale.
    expect(worldDataStaleReason(market(), BOOK_TS * 1000 + 30_000)).toBeNull();
    expect(worldDataStaleReason(market(), BOOK_TS * 1000 + 30_001)).toMatch(/ms old, limit 30000 ms/);
    // Far from close: 300 s limit.
    const far = market({ closeTimeSec: CLOSE + 7200 });
    expect(worldDataStaleReason(far, BOOK_TS * 1000 + 299_000)).toBeNull();
    expect(worldDataStaleReason(far, BOOK_TS * 1000 + 300_001)).toMatch(/limit 300000 ms/);
    // The read time counts too.
    expect(worldDataStaleReason(market({ readAtMs: NOW - 40_000 }), NOW)).toMatch(/ms old/);
    expect(worldDataStaleReason(market(), CLOSE * 1000)).toMatch(/past its close/);
    expect(worldDataStaleReason(market(), CLOSE * 1000 - 60_000)).toMatch(/inside settlement window/);
    expect(worldDataStaleReason(market({ status: "closed" }), NOW)).toMatch(/not active/);
  });
});

describe("Up/Down open-minute basis (spec 015)", () => {
  it("applies basis = Phoenix open-minute close − World open to spot", () => {
    const e = evaluateWorldMarket(market(), ref({ openRefUsd: OPEN + 76 }), params());
    if (e.fair?.method !== "updown-lognormal-twap") throw new Error("expected up/down fair");
    expect(e.fair.basis?.usd).toBeCloseTo(76, 9);
    expect(e.fair.basis?.method).toBe("open-minute Phoenix − World open");
    expect(e.fair.basis?.spotAdjustedUsd).toBeCloseTo(54700 - 76, 9);
    expect(e.fair.inputs.S).toBe(54700);
    const tau = CLOSE - NOW / 1000;
    const want = fairYes({ S: 54700 - 76, K: OPEN, tauSec: tau, sigmaAnnual: 0.6, twapSec: 60 }).pYes;
    expect(e.fair.yes).toBe(want);
    expect(e.inputs.find((i) => i.name === "basis (Phoenix − World open)")?.value).toBeCloseTo(76, 9);
    expect(e.inputs.find((i) => i.name === "spot adjusted")?.value).toBeCloseTo(54700 - 76, 9);
  });

  it("sign: Phoenix above Chainlink lowers fair YES; below raises it", () => {
    const raw = evaluateWorldMarket(market(), ref(), params()).fair?.yes as number;
    const above = evaluateWorldMarket(market(), ref({ openRefUsd: OPEN + 76 }), params()).fair?.yes as number;
    const below = evaluateWorldMarket(market(), ref({ openRefUsd: OPEN - 50 }), params()).fair?.yes as number;
    expect(above).toBeLessThan(raw);
    expect(below).toBeGreaterThan(raw);
  });

  it("no open-minute reference → no basis, raw spot, stated", () => {
    const e = evaluateWorldMarket(market(), ref(), params());
    if (e.fair?.method !== "updown-lognormal-twap") throw new Error("expected up/down fair");
    expect(e.fair.basis).toBeNull();
    const tau = CLOSE - NOW / 1000;
    expect(e.fair.yes).toBe(fairYes({ S: 54700, K: OPEN, tauSec: tau, sigmaAnnual: 0.6, twapSec: 60 }).pYes);
    expect(e.assumptions.some((a) => a.includes("not adjusted"))).toBe(true);
    expect(e.inputs.some((i) => i.name.startsWith("basis"))).toBe(false);
  });
});

// Live fixture WXBTCYR-26LOW-B45K (packages/venue-world/fixtures/mcp), recorded 2026-12-03.
describe("evaluateWorldMarket on a barrier market (spec 013)", () => {
  const B_TS = 1796313602;
  const B_NOW = B_TS * 1000 + 2000;
  const YEAR_START = Date.UTC(2026, 0, 1) / 1000;
  const YEAR_END = Date.UTC(2027, 0, 1) / 1000;
  const bMarket = (over: Partial<WorldEvalMarket> = {}): WorldEvalMarket => ({
    ticker: "WXBTCYR-26LOW-B45K",
    kind: "barrier-low",
    status: "active",
    closeTimeSec: 1798750800,
    openTimeSec: 1788307200,
    fractionalTrading: false,
    barrierUsd: 45_000,
    barrierWindowStartSec: YEAR_START,
    barrierWindowEndSec: YEAR_END,
    book: {
      yes: { bid: 0.23741221, ask: 0.25265148, bidQty: 39.585194, askQty: 39.585194, tsSec: B_TS },
      no: { bid: 0.74742191, ask: 0.76250075, bidQty: 13.116391, askQty: 13.116391, tsSec: B_TS },
    },
    readAtMs: B_NOW,
    source: SRC,
    ...over,
  });
  const bRef = (over: Partial<PhoenixReference> = {}): PhoenixReference => ({
    spotUsd: 51_987,
    sigmaAnnual: 0.5,
    readAtMs: B_NOW,
    source: "Phoenix BTC mark + realized vol (14 d hourly)",
    volWindow: "14 d of closed 1h candles (336 hourly returns)",
    ...over,
  });
  const ytd = {
    kind: "low" as const,
    valueUsd: 74_500,
    source: "user-confirmed",
    observedAtMs: B_NOW - 60_000,
  };
  const bParams = (over: Partial<EvaluateParams> = {}): EvaluateParams => ({
    stakeUsd: 5,
    nowMs: B_NOW,
    ytdExtreme: ytd,
    ...over,
  });

  it("prices the touch probability with the long-window vol, and shows model, window and YTD source", () => {
    const e = evaluateWorldMarket(bMarket(), bRef(), bParams());
    if (e.fair?.method !== "barrier-touch") throw new Error("expected barrier fair value");
    const tau = YEAR_END - B_NOW / 1000;
    const r = barrierTouch({ direction: "low", S: 51_987, B: 45_000, tauSec: tau, sigmaAnnual: 0.5 });
    expect(r.ok && e.fair.yes).toBe(r.ok && r.pYes);
    expect(e.fair.yes).toBeGreaterThan(0.3);
    expect(e.fair.yes).toBeLessThan(0.33);
    expect(e.fair.model).toBe("touch, zero drift, continuous monitoring");
    expect(e.fair.inputs.volWindow).toContain("14 d");
    expect(e.fair.inputs.ytdSource).toBe("user-confirmed");
    expect(e.fair.inputs.tauSec).toBeCloseTo(tau, 6);
    expect(e.fair.inputs.windowEnd).toBe("2027-01-01T00:00:00.000Z");
    // fair ≈ 0.319 vs YES ask 0.2527: an edge on YES, sized in whole contracts
    expect(e.verdict).toBe("edge-yes");
    expect(e.sides.yes?.netEdgePerContract).toBeCloseTo(e.fair.yes - 0.25265148, 12);
    expect(e.inputs.find((i) => i.name === "YTD low")).toMatchObject({
      source: "user-confirmed",
      ageMs: 60_000,
    });
    expect(e.assumptions.some((a) => a.includes("continuous monitoring"))).toBe(true);
    expect(e.assumptions.some((a) => a.startsWith("Phoenix spot unadjusted"))).toBe(true);
  });

  it("needs a YTD extreme of the right kind, recent and inside the window", () => {
    const miss = evaluateWorldMarket(bMarket(), bRef(), bParams({ ytdExtreme: undefined }));
    expect(miss.verdict).toBe("not-actionable");
    expect(miss.reasons[0]).toContain("needs YTD extreme");
    expect(miss.fair).toBeNull();
    const wrong = evaluateWorldMarket(bMarket(), bRef(), bParams({ ytdExtreme: { ...ytd, kind: "high" } }));
    expect(wrong.reasons[0]).toContain("needs YTD extreme");
    const old = evaluateWorldMarket(
      bMarket(),
      bRef(),
      bParams({ ytdExtreme: { ...ytd, observedAtMs: B_NOW - 25 * 3600_000 } }),
    );
    expect(old.reasons[0]).toContain("h old");
    const early = evaluateWorldMarket(
      bMarket(),
      bRef(),
      bParams({ ytdExtreme: { ...ytd, observedAtMs: YEAR_START * 1000 - 1 } }),
    );
    expect(early.verdict).toBe("not-actionable");
  });

  it("refuses the short Up/Down volatility", () => {
    const { volWindow: _drop, ...short } = bRef();
    const e = evaluateWorldMarket(bMarket(), short, bParams());
    expect(e.verdict).toBe("not-actionable");
    expect(e.reasons[0]).toContain("long-window volatility");
  });

  it("already touched: fair YES = 1 exactly and the verdict says check settlement", () => {
    const e = evaluateWorldMarket(bMarket(), bRef(), bParams({ ytdExtreme: { ...ytd, valueUsd: 44_000 } }));
    expect(e.verdict).toBe("not-actionable");
    expect(e.reasons[0]).toBe("already touched; check settlement");
    expect(e.fair?.yes).toBe(1);
    expect(e.fair?.no).toBe(0);
    expect(e.suggestedStakeUsd).toBe(0);
  });

  it("far barrier: shown as ≈0, no edge claimed", () => {
    const e = evaluateWorldMarket(
      bMarket({ kind: "barrier-high", barrierUsd: 250_000 }),
      bRef(),
      bParams({ ytdExtreme: { ...ytd, kind: "high", valueUsd: 126_000 } }),
    );
    expect(e.verdict).toBe("no-edge");
    expect(e.reasons[0]).toContain("≈0");
    expect(e.suggestedStakeUsd).toBe(0);
  });

  it("long-dated: World data is fresh up to 300 s", () => {
    const e = evaluateWorldMarket(
      bMarket(),
      bRef({ readAtMs: B_NOW + 200_000 }),
      bParams({ nowMs: B_NOW + 200_000 }),
    );
    expect(e.verdict).toBe("edge-yes");
    const s = evaluateWorldMarket(
      bMarket(),
      bRef({ readAtMs: B_NOW + 400_000 }),
      bParams({ nowMs: B_NOW + 400_000 }),
    );
    expect(s.verdict).toBe("stale");
  });

  // Codex review case: YTD low 46k read 23 h ago, YES ask 0.30 / NO ask 0.60 → edge-no on the model alone.
  const codexCase = (bridgeLow: number | null, complete = true) => {
    const observedAtMs = B_NOW - 23 * 3600_000;
    const book = {
      yes: { bid: 0.29, ask: 0.3, bidQty: 1000, askQty: 1000, tsSec: B_TS },
      no: { bid: 0.59, ask: 0.6, bidQty: 1000, askQty: 1000, tsSec: B_TS },
    };
    const bridge = {
      fromMs: observedAtMs,
      toMs: B_NOW - 1000,
      barMs: 60_000,
      coveredToMs: B_NOW,
      complete,
      ...(complete ? {} : { reason: "hole in the candles at 2026-12-03T00:00:00.000Z" }),
      low: bridgeLow,
      high: 53_000,
      bars: 1380,
      source: "Phoenix BTC 1m candles",
    };
    return evaluateWorldMarket(
      bMarket({ book }),
      bRef({ bridge }),
      bParams({
        stakeUsd: 100,
        protocolFeePerContract: 0,
        ytdExtreme: { kind: "low", valueUsd: 46_000, source: "user-confirmed", observedAtMs },
      }),
    );
  };

  it("bridged: a clean gap gives the edge and a stake", () => {
    const e = codexCase(50_100);
    expect(e.verdict).toBe("edge-no");
    expect(e.suggestedStakeUsd).toBeGreaterThan(0);
    expect(e.stakeWithheld).toBeUndefined();
    if (e.fair?.method !== "barrier-touch") throw new Error("expected barrier fair");
    expect(e.fair.inputs.bridgedExtremeUsd).toBe(50_100);
    expect(e.fair.inputs.effectiveExtremeUsd).toBe(46_000);
  });

  it("regression: a touch-and-rebound inside the gap is caught (probably touched, no stake)", () => {
    const e = codexCase(44_000);
    expect(e.verdict).toBe("not-actionable");
    expect(e.reasons[0]).toBe("probably touched on Phoenix; check settlement");
    expect(e.reasons[1]).toContain("44000");
    expect(e.fair).toBeNull();
    expect(e.suggestedStakeUsd).toBe(0);
    expect(e.stakeWithheld).toEqual(["probably touched on Phoenix"]);
    // even a partial bridge that shows the crossing is enough
    expect(codexCase(44_000, false).reasons[0]).toBe("probably touched on Phoenix; check settlement");
  });

  it("withholds the stake when the bridge has holes, is missing, or comes within 1% of the barrier", () => {
    const holed = codexCase(50_100, false);
    expect(holed.verdict).toBe("edge-no");
    expect(holed.fair?.yes).toBeGreaterThan(0);
    expect(holed.suggestedStakeUsd).toBe(0);
    expect(holed.stakeWithheld?.[0]).toContain("incomplete");
    const near = codexCase(45_300);
    expect(near.suggestedStakeUsd).toBe(0);
    expect(near.stakeWithheld?.[0]).toContain("within 1%");
    if (near.fair?.method !== "barrier-touch") throw new Error("expected barrier fair");
    expect(near.fair.inputs.effectiveExtremeUsd).toBe(45_300);
    const none = codexCase(null);
    expect(none.stakeWithheld).toBeUndefined();
    const missing = evaluateWorldMarket(bMarket(), bRef({ bridge: undefined }), bParams());
    expect(missing.stakeWithheld?.[0]).toContain("no Phoenix candles");
  });

  it("Phoenix spot through the barrier is probably touched, not a 0/1 fair", () => {
    const e = evaluateWorldMarket(bMarket(), bRef({ spotUsd: 44_900 }), bParams());
    expect(e.verdict).toBe("not-actionable");
    expect(e.reasons[0]).toBe("probably touched on Phoenix; check settlement");
    expect(e.fair).toBeNull();
  });

  it("worldDataStaleReason needs no TWAP for barrier markets", () => {
    expect(worldDataStaleReason(bMarket(), B_NOW)).toBeNull();
    expect(worldDataStaleReason(bMarket(), B_NOW + 300_001)).toMatch(/limit 300000 ms/);
    expect(worldDataStaleReason(bMarket({ kind: "unsupported" }), B_NOW)).toMatch(/unsupported/);
  });

  it("unsupported when the barrier window was not parsed", () => {
    const e = evaluateWorldMarket(bMarket({ barrierWindowEndSec: undefined }), bRef(), bParams());
    expect(e.verdict).toBe("unsupported");
  });
});

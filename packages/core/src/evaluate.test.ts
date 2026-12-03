import { describe, expect, it } from "vitest";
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
    expect(b.reasons[0]).toContain("spec 013");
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

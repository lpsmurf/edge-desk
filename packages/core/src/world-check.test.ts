import { describe, expect, it } from "vitest";
import type { TopOfBookWithTs } from "./evaluate.js";
import { checkWorldOrder, type WorldCheckTicket } from "./world-check.js";

const NOW = 1_796_313_710_000;
const TS = NOW / 1000 - 2;
// Recorded 2026-12-03, WXBTC60M-26DEC031600-60 top of book.
const book = (): TopOfBookWithTs => ({
  yes: { bid: 0.4231729, ask: 0.71495507, bidQty: 13.988665, askQty: 13.988665, tsSec: TS },
  no: { bid: 0.28498829, ask: 0.57681542, bidQty: 17.338765, askQty: 17.338765, tsSec: TS },
});
const ticket = (over: Partial<WorldCheckTicket> = {}): WorldCheckTicket => ({
  side: "no",
  sizeAtomicUsdc: "5000000",
  maxAvgPrice: 0.5883,
  expiresAtMs: NOW + 60_000,
  minNetEdge: 0.02,
  ...over,
});
const fresh = (over: Partial<Parameters<typeof checkWorldOrder>[1]> = {}) => ({
  book: book(),
  readAtMs: NOW - 1000,
  fairSide: 0.7,
  feesPerContract: 0.01,
  fractionalTrading: false,
  ...over,
});

describe("checkWorldOrder", () => {
  it("accepts a fresh book within limits and walks whole contracts", () => {
    const r = checkWorldOrder(ticket(), fresh(), NOW);
    if (!r.ok) throw new Error(r.reason);
    expect(r.contracts).toBe(8); // $5 / 0.5768 = 8.67 -> 8 whole contracts
    expect(r.avgPrice).toBeCloseTo(0.57681542, 8);
    expect(r.netEdgePerContract).toBeCloseTo(0.7 - 0.57681542 - 0.01, 8);
  });

  it("refuses an expired ticket", () => {
    const r = checkWorldOrder(ticket({ expiresAtMs: NOW }), fresh(), NOW);
    expect(r).toEqual({ ok: false, reason: expect.stringMatching(/^expired/) });
  });

  it("refuses a stale book by read time or by the older side's ts", () => {
    expect(checkWorldOrder(ticket(), fresh({ readAtMs: NOW - 30_001 }), NOW).ok).toBe(false);
    const b = book();
    if (b.yes) b.yes.tsSec = NOW / 1000 - 31; // the other side, still counts
    const r = checkWorldOrder(ticket(), fresh({ book: b }), NOW);
    expect(r.ok === false && r.reason).toMatch(/^stale/);
  });

  it("refuses when the ticket side has no ask", () => {
    const b = book();
    if (b.no) {
      b.no.ask = null;
      b.no.askQty = null;
    }
    const r = checkWorldOrder(ticket(), fresh({ book: b }), NOW);
    expect(r.ok === false && r.reason).toMatch(/no ask on the NO side/);
    const gone = checkWorldOrder(ticket(), fresh({ book: { yes: book().yes, no: null } }), NOW);
    expect(gone.ok).toBe(false);
  });

  it("refuses when the price moved past the max average price", () => {
    const r = checkWorldOrder(ticket({ maxAvgPrice: 0.57 }), fresh(), NOW);
    expect(r.ok === false && r.reason).toMatch(/^price moved: average price/);
  });

  it("refuses when the stake no longer buys a whole contract", () => {
    const r = checkWorldOrder(ticket({ sizeAtomicUsdc: "500000" }), fresh(), NOW);
    expect(r.ok === false && r.reason).toMatch(/one whole contract/);
  });

  it("refuses when the net edge is gone", () => {
    const r = checkWorldOrder(ticket(), fresh({ fairSide: 0.6 }), NOW);
    expect(r.ok === false && r.reason).toMatch(/^edge gone/);
    // fees alone can remove it
    expect(checkWorldOrder(ticket(), fresh({ feesPerContract: 0.11 }), NOW).ok).toBe(false);
  });

  it("counts contracts from the exact ticket size, not one atomic unit more", () => {
    const at = (askPrice: number, sizeAtomicUsdc: string) => {
      const b = book();
      if (b.no) b.no = { ...b.no, ask: askPrice, askQty: 100 };
      return checkWorldOrder(
        ticket({ sizeAtomicUsdc, maxAvgPrice: 1 }),
        fresh({ book: b, fairSide: 0.99, feesPerContract: 0 }),
        NOW,
      );
    };
    // 1.000001 / 0.500001 = 1.999998…: one contract (size + 1 unit would have afforded two).
    const boundary = at(0.500001, "1000001");
    expect(boundary.ok && boundary.contracts).toBe(1);
    // Float noise below one atomic unit still counts: 0.3 / 0.1 = 2.9999… -> 3.
    const noisy = at(0.1, "300000");
    expect(noisy.ok && noisy.contracts).toBe(3);
  });

  it("refuses when the book cannot fill the ticket size (depth-limited walk)", () => {
    // Codex repro: $25 ticket, ask 0.50 qty 1 -> one contract fills while PayBox spends $25.
    const b = book();
    if (b.no) b.no = { ...b.no, ask: 0.5, askQty: 1 };
    const r = checkWorldOrder(
      ticket({ sizeAtomicUsdc: "25000000", maxAvgPrice: 0.51 }),
      fresh({ book: b, fairSide: 0.8, feesPerContract: 0.01 }),
      NOW,
    );
    expect(r.ok === false && r.reason).toMatch(/^book too thin for ticket size/);
    // Exactly enough depth: the leftover is below one contract's cost.
    if (b.no) b.no.askQty = 50;
    const full = checkWorldOrder(
      ticket({ sizeAtomicUsdc: "25000000", maxAvgPrice: 0.51 }),
      fresh({ book: b, fairSide: 0.8, feesPerContract: 0.01 }),
      NOW,
    );
    expect(full.ok && full.contracts).toBe(50);
  });

  it("refuses a malformed size", () => {
    expect(checkWorldOrder(ticket({ sizeAtomicUsdc: "5e6" }), fresh(), NOW).ok).toBe(false);
  });
});

describe("fractional markets", () => {
  it("refuses when the visible book does not cover the full spend (Codex input)", () => {
    const b = book();
    const yes = b.yes ? { ...b.yes, ask: 0.5, askQty: 2 } : null;
    const r = checkWorldOrder(
      ticket({ side: "yes", sizeAtomicUsdc: "1445349", maxAvgPrice: 0.6, minNetEdge: 0.02 }),
      fresh({ book: { yes, no: b.no }, fairSide: 0.8, fractionalTrading: true }),
      NOW,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/book too thin/);
  });

  it("passes when the book covers the full spend", () => {
    const b = book();
    const yes = b.yes ? { ...b.yes, ask: 0.5, askQty: 10 } : null;
    const r = checkWorldOrder(
      ticket({ side: "yes", sizeAtomicUsdc: "1445349", maxAvgPrice: 0.6, minNetEdge: 0.02 }),
      fresh({ book: { yes, no: b.no }, fairSide: 0.8, fractionalTrading: true }),
      NOW,
    );
    expect(r.ok).toBe(true);
  });
});

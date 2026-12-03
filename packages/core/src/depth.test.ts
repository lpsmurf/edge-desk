import { describe, expect, it } from "vitest";
import { asksFor, type BookLevel, walkBook, walkBookWhole } from "./depth.js";

/** Small seeded PRNG (mulberry32) so the random cases are reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Recorded 2026-12-03, WXBTCYR-26LOW-B45K top of book.
const B45K = {
  yes: { ask: 0.25265148, askQty: 39.585194 },
  no: { ask: 0.76250075, askQty: 13.116391 },
};

describe("walkBook", () => {
  it("B45K: $5 YES fills entirely at the top ask", () => {
    const r = walkBook(asksFor("yes", B45K), 5);
    expect(r.filledUsd).toBeCloseTo(5, 12);
    expect(r.contracts).toBeCloseTo(5 / 0.25265148, 9);
    expect(r.avgPrice).toBeCloseTo(0.25265148, 12);
    expect(r.unfilledUsd).toBe(0);
    expect(r.levelsUsed).toBe(1);
    expect(r.complete).toBe(true);
  });
  it("B45K: $20 YES exhausts the top level, rest unfilled", () => {
    const notional = 39.585194 * 0.25265148; // ≈ 10.0013
    const r = walkBook(asksFor("yes", B45K), 20);
    expect(r.filledUsd).toBeCloseTo(notional, 9);
    expect(r.filledUsd).toBeCloseTo(10.0013, 4);
    expect(r.contracts).toBeCloseTo(39.585194, 9);
    expect(r.unfilledUsd).toBeCloseTo(20 - notional, 9);
    expect(r.complete).toBe(false);
  });
  it("spending exactly the book's notional is complete", () => {
    const notional = 39.585194 * 0.25265148;
    const r = walkBook(asksFor("yes", B45K), notional);
    expect(r.complete).toBe(true);
    expect(r.unfilledUsd).toBe(0);
    expect(r.filledUsd).toBeLessThanOrEqual(notional);
  });
  it("walks multiple levels cheapest first with a partial last level", () => {
    // 10 @ 0.2 = 2, 10 @ 0.3 = 3, then 1 left at 0.5 → 2 contracts
    const asks = [
      { price: 0.2, qty: 10 },
      { price: 0.3, qty: 10 },
      { price: 0.5, qty: 10 },
    ];
    const r = walkBook(asks, 6);
    expect(r.filledUsd).toBeCloseTo(6, 12);
    expect(r.contracts).toBeCloseTo(22, 9);
    expect(r.avgPrice).toBeCloseTo(6 / 22, 12);
    expect(r.levelsUsed).toBe(3);
    expect(r.complete).toBe(true);
  });
  it("sorts unsorted input without mutating it", () => {
    const asks: BookLevel[] = [
      { price: 0.5, qty: 10 },
      { price: 0.2, qty: 10 },
      { price: 0.3, qty: 10 },
    ];
    const before = structuredClone(asks);
    const r = walkBook(asks, 3.5);
    // 2 at 0.2, then 1.5 / 0.3 = 5 contracts
    expect(r.contracts).toBeCloseTo(15, 9);
    expect(r.levelsUsed).toBe(2);
    expect(asks).toEqual(before);
  });
  it("skips zero-qty levels", () => {
    const r = walkBook(
      [
        { price: 0.1, qty: 0 },
        { price: 0.4, qty: 5 },
      ],
      1,
    );
    expect(r.contracts).toBeCloseTo(2.5, 12);
    expect(r.levelsUsed).toBe(1);
  });
  it("zero stake fills nothing and is complete", () => {
    const r = walkBook(asksFor("yes", B45K), 0);
    expect(r).toEqual({
      requestedUsd: 0,
      filledUsd: 0,
      contracts: 0,
      avgPrice: null,
      unfilledUsd: 0,
      levelsUsed: 0,
      complete: true,
    });
  });
  it("empty book fills nothing and is incomplete", () => {
    const r = walkBook([], 5);
    expect(r.filledUsd).toBe(0);
    expect(r.avgPrice).toBeNull();
    expect(r.unfilledUsd).toBe(5);
    expect(r.complete).toBe(false);
    expect(walkBook([], 0).complete).toBe(true);
  });
  it("throws RangeError on invalid inputs", () => {
    const ok = [{ price: 0.5, qty: 1 }];
    for (const s of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => walkBook(ok, s)).toThrow(RangeError);
    }
    for (const price of [0, -0.1, 1.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => walkBook([{ price, qty: 1 }], 1)).toThrow(RangeError);
    }
    for (const qty of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => walkBook([{ price: 0.5, qty }], 1)).toThrow(RangeError);
    }
    expect(() => walkBookWhole([{ price: 0, qty: 1 }], 1)).toThrow(RangeError);
  });
  it("accepts price exactly 1", () => {
    expect(walkBook([{ price: 1, qty: 3 }], 2).contracts).toBeCloseTo(2, 12);
  });
  it("seeded random books: filledUsd <= stake and <= book notional", () => {
    const rand = mulberry32(20261203);
    for (let n = 0; n < 400; n++) {
      const levels = Math.floor(rand() * 5);
      const asks: BookLevel[] = [];
      for (let i = 0; i < levels; i++) {
        asks.push({ price: Math.max(1e-6, rand()), qty: rand() < 0.1 ? 0 : rand() * 100 });
      }
      const stake = rand() < 0.05 ? 0 : rand() * 60;
      const notional = asks.reduce((s, l) => s + l.price * l.qty, 0);
      for (const r of [walkBook(asks, stake), walkBookWhole(asks, stake)]) {
        expect(r.filledUsd).toBeLessThanOrEqual(stake);
        expect(r.filledUsd).toBeLessThanOrEqual(notional * (1 + 1e-12));
        expect(r.filledUsd + r.unfilledUsd).toBeCloseTo(stake, 9);
        expect(r.contracts).toBeGreaterThanOrEqual(0);
      }
      const frac = walkBook(asks, stake);
      expect(frac.complete).toBe(stake <= notional + 1e-9 * Math.max(1, stake));
    }
  });
});

describe("walkBookWhole", () => {
  it("B45K: $5 YES buys 19 whole contracts, leftover reported", () => {
    const r = walkBookWhole(asksFor("yes", B45K), 5);
    expect(r.contracts).toBe(19); // floor(5 / 0.25265148) = floor(19.79)
    expect(r.filledUsd).toBeCloseTo(19 * 0.25265148, 12);
    expect(r.unfilledUsd).toBeCloseTo(5 - 19 * 0.25265148, 12);
    expect(r.complete).toBe(true);
  });
  it("B45K: $20 YES buys only the 39 whole contracts on the book", () => {
    const r = walkBookWhole(asksFor("yes", B45K), 20);
    expect(r.contracts).toBe(39);
    expect(r.filledUsd).toBeCloseTo(39 * 0.25265148, 12);
    expect(r.complete).toBe(false);
  });
  it("exact whole-contract stake is complete", () => {
    const r = walkBookWhole([{ price: 0.1, qty: 30 }], 0.3);
    expect(r.contracts).toBe(3);
    expect(r.unfilledUsd).toBe(0);
    expect(r.complete).toBe(true);
  });
  it("moves past a level with only a fractional contract", () => {
    const r = walkBookWhole(
      [
        { price: 0.2, qty: 0.5 },
        { price: 0.4, qty: 10 },
      ],
      1,
    );
    expect(r.contracts).toBe(2);
    expect(r.levelsUsed).toBe(1);
    expect(r.complete).toBe(true);
  });
  it("multi-level whole fill", () => {
    // 2 @ 0.3 = 0.6, then 0.4 / 0.35 → 1 contract
    const r = walkBookWhole(
      [
        { price: 0.35, qty: 5 },
        { price: 0.3, qty: 2 },
      ],
      1,
    );
    expect(r.contracts).toBe(3);
    expect(r.filledUsd).toBeCloseTo(0.95, 12);
    expect(r.levelsUsed).toBe(2);
    expect(r.complete).toBe(true);
  });
});

describe("asksFor", () => {
  it("returns the top-of-book ask for each side", () => {
    expect(asksFor("yes", B45K)).toEqual([{ price: 0.25265148, qty: 39.585194 }]);
    expect(asksFor("no", B45K)).toEqual([{ price: 0.76250075, qty: 13.116391 }]);
  });
  it("is empty when the side, the ask or the size is missing", () => {
    expect(asksFor("no", { yes: B45K.yes, no: null })).toEqual([]);
    expect(asksFor("yes", { yes: { ask: null, askQty: 5 }, no: null })).toEqual([]);
    expect(asksFor("yes", { yes: { ask: 0.3, askQty: 0 }, no: null })).toEqual([]);
  });
  it("asksFor returns no level when askQty is null", () => {
    expect(asksFor("yes", { yes: { ask: 0.5, askQty: null }, no: null })).toEqual([]);
  });
});

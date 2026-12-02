import { describe, expect, it } from "vitest";
import { sizePosition } from "./kelly.js";

const base = {
  pFair: 0.7,
  price: 0.5,
  feePerContract: 0,
  bankroll: 1000,
  fraction: 0.25,
  maxStake: 1e9,
  maxBankrollShare: 1,
};

describe("sizePosition", () => {
  it("zero edge gives no bet", () => {
    const r = sizePosition({ ...base, pFair: 0.5 });
    expect(r).toEqual({ kellyFull: 0, kellyUsed: 0, stake: 0, contracts: 0 });
  });
  it("positive edge: f* = (0.7-0.5)/0.5 = 0.4, quarter Kelly stake 100", () => {
    const r = sizePosition(base);
    expect(r.kellyFull).toBeCloseTo(0.4, 12);
    expect(r.kellyUsed).toBeCloseTo(0.1, 12);
    expect(r.stake).toBeCloseTo(100, 9);
    expect(r.contracts).toBeCloseTo(200, 9);
  });
  it("price 0 and 1 give no bet", () => {
    expect(sizePosition({ ...base, price: 0 }).stake).toBe(0);
    expect(sizePosition({ ...base, price: 1 }).stake).toBe(0);
  });
  it("fee pushing price to 1 or above gives no bet", () => {
    expect(sizePosition({ ...base, price: 0.99, feePerContract: 0.01 }).stake).toBe(0);
  });
  it("fee pushing edge negative gives no bet", () => {
    expect(sizePosition({ ...base, pFair: 0.52, feePerContract: 0.03 }).stake).toBe(0);
    expect(sizePosition({ ...base, pFair: 0.52 }).stake).toBeGreaterThan(0);
  });
  it("fee reduces the Kelly fraction and prices contracts at p'", () => {
    const r = sizePosition({ ...base, feePerContract: 0.1 });
    expect(r.kellyFull).toBeCloseTo((0.7 - 0.6) / 0.4, 12);
    expect(r.contracts).toBeCloseTo(r.stake / 0.6, 9);
  });
  it("maxStake caps the stake", () => {
    const r = sizePosition({ ...base, maxStake: 40 });
    expect(r.stake).toBe(40);
    expect(r.kellyUsed).toBeCloseTo(0.04, 12);
  });
  it("maxBankrollShare caps the stake", () => {
    const r = sizePosition({ ...base, maxBankrollShare: 0.05 });
    expect(r.stake).toBeCloseTo(50, 9);
  });
  it("the tighter cap wins", () => {
    expect(sizePosition({ ...base, maxStake: 30, maxBankrollShare: 0.05 }).stake).toBe(30);
  });
  it("zero bankroll gives no bet", () => {
    expect(sizePosition({ ...base, bankroll: 0 }).stake).toBe(0);
  });
});

describe("sizePosition input validation (Codex review)", () => {
  const base = {
    pFair: 0.7,
    price: 0.5,
    feePerContract: 0.01,
    bankroll: 1000,
    fraction: 0.25,
    maxStake: 100,
    maxBankrollShare: 0.1,
  };
  it.each([
    ["negative fee", { feePerContract: -0.5 }],
    ["NaN fraction", { fraction: Number.NaN }],
    ["pFair above 1", { pFair: 1.2 }],
    ["price above 1", { price: 1.5 }],
    ["negative bankroll", { bankroll: -1 }],
    ["share above 1", { maxBankrollShare: 2 }],
  ])("rejects %s", (_name, override) => {
    expect(() => sizePosition({ ...base, ...override })).toThrow(RangeError);
  });
});

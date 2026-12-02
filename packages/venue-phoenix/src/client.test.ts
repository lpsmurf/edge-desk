import { describe, expect, it, vi } from "vitest";
import {
  normaliseCandle,
  normaliseMarketStats,
  normaliseTrade,
  PhoenixTimeoutError,
  toNumber,
  withDeadline,
} from "./client.js";

describe("withDeadline", () => {
  it("rejects a never-resolving promise with PhoenixTimeoutError", async () => {
    vi.useFakeTimers();
    try {
      const p = withDeadline(new Promise<never>(() => undefined), 5000, "stalled body");
      const check = expect(p).rejects.toBeInstanceOf(PhoenixTimeoutError);
      await vi.advanceTimersByTimeAsync(5000);
      await check;
      await expect(p).rejects.toThrow("phoenix: stalled body timed out after 5000 ms");
    } finally {
      vi.useRealTimers();
    }
  });
  it("passes through a value that arrives in time", async () => {
    await expect(withDeadline(Promise.resolve(7), 50, "x")).resolves.toBe(7);
  });
});

describe("toNumber", () => {
  it("accepts number, string and bigint", () => {
    expect(toNumber(1.5, "x")).toBe(1.5);
    expect(toNumber("72.28", "x")).toBe(72.28);
    expect(toNumber(5n, "x")).toBe(5);
  });
  it("rejects missing, empty and non-finite values", () => {
    expect(() => toNumber(undefined, "x")).toThrow(/x/);
    expect(() => toNumber("", "x")).toThrow();
    expect(() => toNumber("abc", "x")).toThrow();
    expect(() => toNumber(Number.NaN, "x")).toThrow();
  });
});

describe("normaliseMarketStats", () => {
  it("maps stats to a snapshot with source and ISO time", () => {
    const s = normaliseMarketStats(
      { mark_price: 72.28, oracle_price: "72.3", current_funding_rate: 0.001, timestamp_ms: 1796238413000n },
      "SOL",
    );
    expect(s).toEqual({
      symbol: "SOL",
      markPrice: 72.28,
      indexPrice: 72.3,
      fundingRate: 0.001,
      source: "phoenix",
      fetchedAt: new Date(1796238413000).toISOString(),
    });
  });
});

describe("normaliseCandle", () => {
  it("maps fields", () => {
    expect(normaliseCandle({ time: 1, open: "2", high: 3, low: 1n, close: 2.5, isFinal: true })).toEqual({
      t: 1,
      o: 2,
      h: 3,
      l: 1,
      c: 2.5,
      isFinal: true,
    });
  });
  it("treats a missing isFinal flag as not final", () => {
    expect(normaliseCandle({ time: 1, open: 1, high: 1, low: 1, close: 1 }).isFinal).toBe(false);
  });
});

describe("normaliseTrade", () => {
  it("parses string numerics", () => {
    const t = normaliseTrade({
      signature: null,
      marketSymbol: "SOL",
      timestamp: 10,
      price: "72.1",
      baseLotsDelta: "-5",
      realizedPnl: "1.25",
      fees: "0.01",
      liquidity: "taker",
      tradeType: "market",
    });
    expect(t.price).toBe(72.1);
    expect(t.baseLotsDelta).toBe(-5);
    expect(t.symbol).toBe("SOL");
  });
});

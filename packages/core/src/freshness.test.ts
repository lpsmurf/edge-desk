import { describe, expect, it } from "vitest";
import { anyStale, FRESHNESS_LIMITS_MS, isStale, MAX_FUTURE_SKEW_MS } from "./freshness.js";
import type { Input, Source } from "./types.js";

const NOW = Date.parse("2026-01-01T00:01:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const input = (source: Source, ageMs: number): Input => ({
  value: 1,
  source,
  fetchedAt: ago(ageMs),
  label: "t",
});

describe("freshness", () => {
  it("limits per source", () => {
    expect(FRESHNESS_LIMITS_MS).toEqual({
      phoenix: 10_000,
      world: 5_000,
      bookmaker: 60_000,
      model: Number.POSITIVE_INFINITY,
    });
  });
  it("boundary: exactly at limit is fresh, 1 ms over is stale", () => {
    expect(isStale(input("world", 5_000), NOW)).toBe(false);
    expect(isStale(input("world", 5_001), NOW)).toBe(true);
    expect(isStale(input("phoenix", 10_001), NOW)).toBe(true);
    expect(isStale(input("bookmaker", 60_000), NOW)).toBe(false);
  });
  it("model inputs never go stale", () => {
    expect(isStale(input("model", 1e12), NOW)).toBe(false);
  });
  it("a fetchedAt more than 2 s in the future is stale; within the skew it is fresh", () => {
    expect(MAX_FUTURE_SKEW_MS).toBe(2_000);
    expect(isStale(input("phoenix", -2_000), NOW)).toBe(false);
    expect(isStale(input("phoenix", -2_001), NOW)).toBe(true);
    expect(isStale(input("model", -60_000), NOW)).toBe(true);
  });
  it("unparseable timestamp is stale", () => {
    expect(isStale({ ...input("world", 0), fetchedAt: "nope" }, NOW)).toBe(true);
  });
  it("custom limits", () => {
    const limits = { ...FRESHNESS_LIMITS_MS, world: 100 };
    expect(isStale(input("world", 200), NOW, limits)).toBe(true);
  });
  it("anyStale", () => {
    expect(anyStale([input("world", 1), input("phoenix", 1)], NOW)).toBe(false);
    expect(anyStale([input("world", 1), input("phoenix", 20_000)], NOW)).toBe(true);
    expect(anyStale([], NOW)).toBe(false);
  });
  it("anyStale skips static inputs (immutable once published)", () => {
    const openPrice: Input = { ...input("world", 3_600_000), static: true };
    expect(anyStale([openPrice, input("phoenix", 1)], NOW)).toBe(false);
    expect(anyStale([openPrice, input("phoenix", 20_000)], NOW)).toBe(true);
  });
});

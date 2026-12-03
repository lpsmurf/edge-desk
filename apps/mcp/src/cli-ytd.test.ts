import { describe, expect, it } from "vitest";
import { ytdFromFlags, ytdFromJson } from "./cli-ytd.js";
import { parseYtdExtreme } from "./handlers.js";

const flags = (...a: string[]) => {
  const values: Record<string, string> = {};
  for (let i = 0; i < a.length; i += 2) values[a[i]?.slice(2) as string] = a[i + 1] as string;
  return values as never;
};
const base = ["--ytd-low", "74500", "--ytd-source", "s"];

describe("cli ytd flags", () => {
  it("requires --ytd-observed-at", () => {
    expect(() => ytdFromFlags(flags(...base))).toThrow(/ytd-observed-at/);
    expect(ytdFromFlags(flags(...base, "--ytd-observed-at", "2026-12-03T09:00:00Z"))?.valueUsd).toBe(74500);
  });
  it("rejects hex and exponent values", () => {
    for (const v of ["0x10", "1e3", "-5", "", "1,000"])
      expect(() =>
        ytdFromFlags(flags("--ytd-low", v, "--ytd-source", "s", "--ytd-observed-at", "2026-12-03T09:00:00Z")),
      ).toThrow();
  });
  it("json ytdExtreme: null is absent, non-object errors", () => {
    expect(ytdFromJson(null)).toBeUndefined();
    expect(ytdFromJson(undefined)).toBeUndefined();
    expect(() => ytdFromJson("x")).toThrow(/object/);
    expect(() => ytdFromJson([1])).toThrow(/object/);
  });
});

describe("parseYtdExtreme observedAt", () => {
  const y = (observedAt: string) => parseYtdExtreme({ kind: "low", valueUsd: 1, source: "s", observedAt });
  it("accepts only ISO with zone", () => {
    expect(y("2026-12-03T09:00:00Z").ok).toBe(true);
    expect(y("2026-12-03T09:00:00.5+02:00").ok).toBe(true);
    for (const bad of ["2026-12-03T09:00:00", "1", "Dec 3 2026", "2026-12-03", "yesterday"])
      expect(y(bad).ok).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { buildHandoffUrl, hasHandoffParams, parseHandoffParams, validateHandoff } from "./handoff.js";

const req = {
  symbol: "SOL",
  side: "long",
  baseUnits: 0.05,
  maxSlippageBps: 30,
  note: "hedge basis",
} as const;
const parse = (qs: string) => parseHandoffParams(new URL(`http://x/?${qs}`).searchParams);

describe("handoff", () => {
  it("round-trips a request", () => {
    const url = buildHandoffUrl("http://localhost:3055", req);
    expect(url).toBe("http://localhost:3055/?symbol=SOL&side=long&size=0.05&slippage=30&note=hedge+basis");
    expect(parseHandoffParams(new URL(url).searchParams)).toEqual({ ok: true, request: req });
  });

  it("ignores extra params such as tx bytes, authority and signatures", () => {
    const r = parse(
      "symbol=BTC&side=short&size=1&slippage=10&tx=AAAA&authority=Abc&signature=x&privateKey=y",
    );
    expect(r).toEqual({
      ok: true,
      request: { symbol: "BTC", side: "short", baseUnits: 1, maxSlippageBps: 10 },
    });
    expect(JSON.stringify(r)).not.toMatch(/AAAA|Abc/);
    expect(buildHandoffUrl("http://h", req)).not.toMatch(/tx|authority|signature/);
  });

  it("rejects bad fields and lists every one", () => {
    const r = parse("symbol=DOGE&side=up&size=-1&slippage=51&note=%3Cb%3E");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toHaveLength(5);
  });

  it.each([
    ["size=0"],
    ["size=NaN"],
    ["size=Infinity"],
    ["size="],
    ["size=1e999"],
    ["slippage=1.5"],
    ["slippage=0"],
    ["slippage=abc"],
    ["side=buy"],
    ["symbol=sol"],
    ["symbol=__proto__"],
  ])("rejects %s", (bad) => {
    const base = new URLSearchParams("symbol=SOL&side=long&size=1&slippage=30");
    const [k, v] = bad.split("=") as [string, string];
    base.set(k, v);
    expect(parseHandoffParams(base).ok).toBe(false);
  });

  it("enforces note length and plain text", () => {
    expect(parse(`symbol=SOL&side=long&size=1&slippage=30&note=${"a".repeat(140)}`).ok).toBe(true);
    expect(parse(`symbol=SOL&side=long&size=1&slippage=30&note=${"a".repeat(141)}`).ok).toBe(false);
    expect(parse("symbol=SOL&side=long&size=1&slippage=30&note=%3Cscript%3E").ok).toBe(false);
  });

  it("rejects control and format characters in the note (bidi, zero-width, Cc/Cf)", () => {
    const base = { symbol: "SOL", side: "long", baseUnits: 1, maxSlippageBps: 30 };
    const bad = [
      ...[0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x200e, 0x200f],
      ...[0x200b, 0x200d, 0xfeff, 0x00ad, 0x0000, 0x0009, 0x000a, 0x007f, 0x0085, 0x2028, 0x2029],
    ];
    for (const cp of bad) {
      const note = `buy ${String.fromCodePoint(cp)}SOL`;
      const r = validateHandoff({ ...base, note });
      expect(r.ok, `U+${cp.toString(16)}`).toBe(false);
      if (!r.ok) expect(r.errors[0]).toMatch(/control or format/);
    }
    expect(parse("symbol=SOL&side=long&size=1&slippage=30&note=%E2%80%AEgnol").ok).toBe(false);
    // Ordinary non-ASCII text still passes.
    expect(validateHandoff({ ...base, note: "Absicherung — café ☕ 日本" }).ok).toBe(true);
  });

  it("missing params are all errors; hasHandoffParams detects them", () => {
    expect(parse("").ok).toBe(false);
    expect(hasHandoffParams(new URLSearchParams("foo=1"))).toBe(false);
    expect(hasHandoffParams(new URLSearchParams("side=long"))).toBe(true);
  });
});

describe("handoff size parsing is linear", () => {
  it("rejects a 100k-char size fast", () => {
    for (const size of ["1".repeat(100_000), `${"1".repeat(100_000)}x`, `${"0".repeat(100_000)}.`]) {
      const t = performance.now();
      const r = parse(`symbol=SOL&side=long&size=${size}&slippage=30`);
      expect(performance.now() - t).toBeLessThan(50);
      expect(r.ok).toBe(false);
    }
  });
  it("still accepts normal decimals", () => {
    for (const size of ["1", "0.5", ".5", "2.", "1e2"]) {
      expect(parse(`symbol=SOL&side=long&size=${size}&slippage=30`).ok).toBe(true);
    }
  });
});

import { describe, expect, it } from "vitest";
import { buildHandoffUrl, hasHandoffParams, parseHandoffParams } from "./handoff.js";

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

  it("missing params are all errors; hasHandoffParams detects them", () => {
    expect(parse("").ok).toBe(false);
    expect(hasHandoffParams(new URLSearchParams("foo=1"))).toBe(false);
    expect(hasHandoffParams(new URLSearchParams("side=long"))).toBe(true);
  });
});

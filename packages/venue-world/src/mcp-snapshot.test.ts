import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseWorldMcpSnapshot } from "./mcp-snapshot.js";

const fx = (name: string): any =>
  JSON.parse(readFileSync(new URL(`../fixtures/mcp/${name}.json`, import.meta.url), "utf8"));

const NOW = Date.parse("2026-12-03T15:00:10Z");
const READ_AT = "2026-12-03T15:00:05Z";

const hourly = () => ({
  market: fx("WXBTC60M-26DEC031500-60.market"),
  orderbook: fx("WXBTC60M-26DEC031500-60.orderbook-after-close"),
  read_at: READ_AT,
});
const barrier = () => ({
  market: fx("WXBTCYR-26LOW-B45K.market"),
  orderbook: fx("WXBTCYR-26LOW-B45K.orderbook"),
  read_at: READ_AT,
});

const reason = (input: unknown): string => {
  const r = parseWorldMcpSnapshot(input, { nowMs: NOW });
  if (r.ok) throw new Error("expected rejection");
  return r.reason;
};

describe("parseWorldMcpSnapshot", () => {
  it("parses the hourly up/down fixture with a null book", () => {
    const r = parseWorldMcpSnapshot(hourly(), { nowMs: NOW });
    if (!r.ok) throw new Error(r.reason);
    const s = r.snapshot;
    expect(s.kind).toBe("updown");
    expect(s.openPriceUsd).toBeCloseTo(52767.87892795354, 8);
    expect(s.twapSeconds).toBe(60);
    expect(s.settlementSource).toContain("Chainlink");
    expect(s.book).toEqual({ yes: null, no: null });
    expect(s.closeTimeSec).toBe(1796313600);
    expect(s.source).toBe("World MCP (via PayBox), passed by agent");
  });

  it("parses the barrier-low fixture", () => {
    const r = parseWorldMcpSnapshot(barrier(), { nowMs: NOW });
    if (!r.ok) throw new Error(r.reason);
    expect(r.snapshot.kind).toBe("barrier-low");
    expect(r.snapshot.barrierUsd).toBe(45000);
    expect(r.snapshot.barrierWindowStartSec).toBe(Date.UTC(2026, 0, 1) / 1000);
    expect(r.snapshot.barrierWindowEndSec).toBe(Date.UTC(2027, 0, 1) / 1000);
    expect(r.snapshot.book.yes).toMatchObject({ bid: 0.23741221, ask: 0.25265148, askQty: 39.585194 });
    expect(r.snapshot.book.no?.ask).toBe(0.76250075);
  });

  it("detects barrier-high, accepts numeric strings, marks other rules unsupported", () => {
    const b = barrier();
    b.market.rulesPrimary.tokens.threshold.value = "above $100,000";
    b.market.rulesSecondary.template = b.market.rulesSecondary.template.replace("lowest", "highest");
    b.orderbook.yes.ask = "0.5";
    const r = parseWorldMcpSnapshot(b, { nowMs: NOW });
    expect(r.ok && r.snapshot.kind).toBe("barrier-high");
    expect(r.ok && r.snapshot.book.yes?.ask).toBe(0.5);
    const u = barrier();
    u.market.rulesPrimary.template = "Something else entirely";
    const ur = parseWorldMcpSnapshot(u, { nowMs: NOW });
    expect(ur.ok && ur.snapshot.kind).toBe("unsupported");
    expect(ur.ok && ur.snapshot.unsupportedReason).toBeTruthy();
  });

  it("prices only the exact barrier rule texts (spec 013 FR-003)", () => {
    const kindOf = (edit: (b: ReturnType<typeof barrier>) => void) => {
      const b = barrier();
      edit(b);
      const r = parseWorldMcpSnapshot(b, { nowMs: NOW });
      if (!r.ok) throw new Error(r.reason);
      return [r.snapshot.kind, r.snapshot.unsupportedReason];
    };
    // "below" settled on the highest price: contradictory
    expect(
      kindOf((b) => {
        b.market.rulesSecondary.template = b.market.rulesSecondary.template.replace("lowest", "highest");
      }),
    ).toEqual(["unsupported", "barrier threshold and settlement description disagree"]);
    // daily-close settlement is a different rule
    expect(
      kindOf((b) => {
        b.market.rulesSecondary.template =
          "The Bitcoin price is the BTC/USD daily close reported on-chain by Chainlink.";
      })[0],
    ).toBe("unsupported");
    // years must agree
    expect(
      kindOf((b) => {
        b.market.rulesSecondary.template = b.market.rulesSecondary.template.replace("2026", "2027");
      })[0],
    ).toBe("unsupported");
    // another asset
    expect(
      kindOf((b) => {
        b.market.rulesPrimary.template = b.market.rulesPrimary.template.replace(
          "Bitcoin (BTC/USD)",
          "Ether (ETH/USD)",
        );
      })[0],
    ).toBe("unsupported");
    // close time outside the rule year
    expect(
      kindOf((b) => {
        b.market.closeTime = Date.UTC(2027, 0, 2) / 1000;
      }),
    ).toEqual(["unsupported", "market close time is outside 2026"]);
    // whitespace differences are tolerated
    expect(
      kindOf((b) => {
        b.market.rulesPrimary.template = `  ${b.market.rulesPrimary.template.replace(/ /g, "  ")}`;
      })[0],
    ).toBe("barrier-low");
  });

  it("truncates long titles and never copies unknown fields", () => {
    const b = barrier();
    b.market.title = "x".repeat(1500);
    (b.market as any).__proto__evil = "nope";
    const r = parseWorldMcpSnapshot(b, { nowMs: NOW });
    if (!r.ok) throw new Error(r.reason);
    expect(r.snapshot.title).toHaveLength(200);
    expect(JSON.stringify(r.snapshot)).not.toContain("evil");
  });

  it("rejects mint mismatch", () => {
    const b = barrier();
    b.orderbook.yesMint = "other";
    expect(reason(b)).toBe("orderbook is for a different market");
  });
  it("rejects two different accounts", () => {
    const b = barrier();
    b.market.accounts.second = { ...Object.values<any>(b.market.accounts)[0], yesMint: "zzz" };
    expect(reason(b)).toMatch(/exactly one account/);
  });
  it("rejects no accounts", () => {
    const b = barrier();
    b.market.accounts = {};
    expect(reason(b)).toMatch(/exactly one account/);
  });
  it("rejects price above 1", () => {
    const b = barrier();
    b.orderbook.yes.ask = 1.2;
    expect(reason(b)).toMatch(/\(0, 1\]/);
  });
  it("rejects negative quantity", () => {
    const b = barrier();
    b.orderbook.no.bidQty = -1;
    expect(reason(b)).toMatch(/>= 0/);
  });
  it("rejects unparseable read_at", () => {
    const b = barrier();
    b.read_at = "yesterday-ish";
    expect(reason(b)).toMatch(/read_at/);
  });
  it("rejects future read_at", () => {
    const b = barrier();
    b.read_at = "2026-12-03T15:05:00Z";
    expect(reason(b)).toMatch(/future/);
  });
  it("rejects open price disagreeing with subtitle", () => {
    const h = hourly();
    h.market.yesSubTitle = "Price to beat: $52,800.00";
    expect(reason(h)).toMatch(/Price to beat/);
  });
  it("rejects closeTime <= openTime", () => {
    const b = barrier();
    b.market.closeTime = b.market.openTime;
    expect(reason(b)).toMatch(/closeTime/);
  });
  it("rejects oversized input", () => {
    const b = barrier();
    (b as any).junk = "x".repeat(200_001);
    expect(reason(b)).toBe("input too large");
  });
  it("rejects non-object input", () => {
    expect(reason("hello")).toMatch(/object/);
    expect(reason(null)).toMatch(/object/);
    expect(reason([1])).toMatch(/object/);
  });
  it("rejects missing market and never throws on circular input", () => {
    expect(reason({ orderbook: {}, read_at: READ_AT })).toMatch(/market/);
    const c: any = {};
    c.self = c;
    expect(parseWorldMcpSnapshot(c).ok).toBe(false);
  });
  it("parses the live hourly book recorded 108 s after open", () => {
    const r = parseWorldMcpSnapshot(
      {
        market: fx("WXBTC60M-26DEC031600-60.market"),
        orderbook: fx("WXBTC60M-26DEC031600-60.orderbook"),
        read_at: "2026-12-03T15:01:50Z",
      },
      { nowMs: Date.parse("2026-12-03T15:02:00Z") },
    );
    if (!r.ok) throw new Error(r.reason);
    const s = r.snapshot;
    expect(s.kind).toBe("updown");
    expect(s.openPriceUsd).toBeCloseTo(54578.34959630552, 8);
    expect(s.book.yes).toEqual({
      bid: 0.4231729,
      ask: 0.71495507,
      bidQty: 13.988665,
      askQty: 13.988665,
      tsSec: 1796313708,
      slotId: 477030574,
    });
    expect(s.book.no?.ask).toBe(0.57681542);
    expect(s.fractionalTrading).toBe(false);
  });

  it("reads fractionalTradingEnabled as a strict boolean", () => {
    const parse = (v: unknown) => {
      const market = { ...fx("WXBTC60M-26DEC031600-60.market"), fractionalTradingEnabled: v };
      const orderbook = fx("WXBTC60M-26DEC031600-60.orderbook");
      const r = parseWorldMcpSnapshot({ market, orderbook, read_at: READ_AT }, { nowMs: NOW });
      if (!r.ok) throw new Error(r.reason);
      return r.snapshot.fractionalTrading;
    };
    expect(parse(true)).toBe(true);
    expect(parse(false)).toBe(false);
    expect(parse("true")).toBe(false);
    expect(parse(1)).toBe(false);
    expect(parse(undefined)).toBe(false);
  });

  it("falls back to the secondary rules text for the barrier settlement source", () => {
    const r = parseWorldMcpSnapshot(barrier(), { nowMs: NOW });
    if (!r.ok) throw new Error(r.reason);
    expect(r.snapshot.settlementSource).toContain("Chainlink");
  });

  it("rejects mints that are not Solana addresses", () => {
    const i = barrier();
    const acct = Object.values(i.market.accounts)[0] as { yesMint: string };
    acct.yesMint = "not-a-mint";
    i.orderbook.yesMint = "not-a-mint";
    expect(reason(i)).toMatch(/not valid Solana addresses/);
  });

  it("rejects identical YES and NO mints", () => {
    const i = barrier();
    const acct = Object.values(i.market.accounts)[0] as { yesMint: string; noMint: string };
    acct.noMint = acct.yesMint;
    i.orderbook.noMint = acct.yesMint;
    expect(reason(i)).toMatch(/must differ/);
  });

  it("rejects millisecond timestamps", () => {
    const i = barrier();
    i.orderbook.yes.ts = 1796313602000;
    expect(reason(i)).toMatch(/Unix-seconds/);
    const j = barrier();
    j.market.closeTime = 1798750800000;
    expect(reason(j)).toMatch(/Unix-seconds/);
  });
  it.each([["0x1"], ["1e-1"], [" 0.5 "], [".5"], ["0b1"], ["Infinity"]])(
    "rejects non-decimal numeric string %s",
    (v) => {
      const i = barrier();
      i.orderbook.yes.ask = v;
      expect(reason(i)).toMatch(/not a finite number/);
    },
  );

  it("normalises -0 to 0", () => {
    const i = barrier();
    i.orderbook.yes.bidQty = "-0";
    i.orderbook.yes.askQty = "-0";
    const r = parseWorldMcpSnapshot(i, { nowMs: NOW });
    if (!r.ok) throw new Error(r.reason);
    expect(Object.is(r.snapshot.book.yes?.askQty, 0)).toBe(true);
  });

  it("rejects a crossed side", () => {
    const i = barrier();
    i.orderbook.yes.bid = 0.3;
    i.orderbook.yes.ask = 0.25;
    expect(reason(i)).toMatch(/crossed/);
  });

  it("rejects a price without its quantity", () => {
    const i = barrier();
    i.orderbook.no.askQty = null;
    expect(reason(i)).toMatch(/both be present or both null/);
  });

  it("treats a reworded up/down rule as unsupported (YES must mean close >= open)", () => {
    const i = hourly();
    i.market.rulesPrimary.template =
      "If the {source} price at {closeTime} is below the {source} price at {openTime}, then the market resolves to Yes. at least the price at {openTime}";
    const r = parseWorldMcpSnapshot(i, { nowMs: NOW });
    if (!r.ok) throw new Error(r.reason);
    expect(r.snapshot.kind).toBe("unsupported");
  });

  it("marks the open price unverified when the subtitle is missing", () => {
    const i = hourly();
    delete i.market.yesSubTitle;
    const r = parseWorldMcpSnapshot(i, { nowMs: NOW });
    if (!r.ok) throw new Error(r.reason);
    expect(r.snapshot.openPriceVerified).toBe(false);
    const ok = parseWorldMcpSnapshot(hourly(), { nowMs: NOW });
    expect(ok.ok && ok.snapshot.openPriceVerified).toBe(true);
  });

  it("rejects a second account smuggled in under __proto__", () => {
    const i = barrier();
    const raw = JSON.stringify(i).replace(
      '"accounts":{',
      '"accounts":{"__proto__":{"yesMint":"So11111111111111111111111111111111111111112","noMint":"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"},',
    );
    expect(reason(JSON.parse(raw))).toMatch(/exactly one account mint pair/);
  });
  it("rejects up/down rules whose open and close times are swapped", () => {
    const i = hourly();
    const t = i.market.rulesPrimary.tokens;
    [t.openTime.value, t.closeTime.value] = [t.closeTime.value, t.openTime.value];
    expect(reason(i)).toMatch(/disagree with the market/);
  });

  it.each([["120.0"], ["0"], ["9999"], ["abc"]])("rejects a malformed settlement window %s", (w) => {
    const i = hourly();
    i.market.rulesSecondary.tokens.window.value = w;
    expect(reason(i)).toMatch(/rules window/);
  });
  it("rejects an overlong settlement source instead of truncating it", () => {
    const i = hourly();
    const src = `Chainlink BTC/USD ${" ".repeat(200)}ETH/USD`;
    i.market.rulesPrimary.tokens.source.value = src;
    i.market.rulesSecondary.tokens.source.value = src;
    expect(reason(i)).toMatch(/settlement source is too long/);
  });
});

describe("barrier threshold grouping (spec 013 review)", () => {
  it("treats malformed thousands grouping as unsupported", () => {
    for (const v of ["below $1,2,3", "below $1,23,456", "below $,500", "below $70,00"]) {
      const b = barrier();
      b.market.rulesPrimary.tokens.threshold.value = v;
      const r = parseWorldMcpSnapshot(b, { nowMs: NOW });
      expect(r.ok && r.snapshot.kind, v).toBe("unsupported");
    }
    const ok = barrier();
    ok.market.rulesPrimary.tokens.threshold.value = "below $70000.5";
    const r = parseWorldMcpSnapshot(ok, { nowMs: NOW });
    expect(r.ok && r.snapshot.kind).toBe("barrier-low");
  });
});

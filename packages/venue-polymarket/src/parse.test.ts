import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  groupMarketsByEvent,
  parseBook,
  parseEvent,
  parseGameStart,
  parseMarket,
  parseTeams,
} from "./parse.js";

// Hand-made synthetic fixtures (see fixtures/synthetic/README.md): not Polymarket data.
const fx = (name: string) =>
  JSON.parse(
    readFileSync(fileURLToPath(new URL(`../fixtures/synthetic/${name}.json`, import.meta.url)), "utf8"),
  );

describe("parseGameStart", () => {
  it("reads Gamma's UTC format", () => {
    expect(parseGameStart("2026-12-04 01:00:00+00")).toBe(Date.parse("2026-12-04T01:00:00Z"));
    expect(parseGameStart("2026-12-04T01:00:00Z")).toBe(Date.parse("2026-12-04T01:00:00Z"));
  });
  it("rejects other zones and junk", () => {
    expect(parseGameStart("2026-12-04 01:00:00-05")).toBeNull();
    expect(parseGameStart("tomorrow")).toBeNull();
    expect(parseGameStart(null)).toBeNull();
  });
});

describe("parseMarket / groupMarketsByEvent", () => {
  it("groups a two-way NBA game with its markets", () => {
    const [ev, ...rest] = groupMarketsByEvent(fx("markets-nba").markets);
    expect(rest).toHaveLength(0);
    expect(ev?.slug).toBe("nba-cle-chi-2026-12-03");
    expect(ev?.closed).toBe(false);
    const ml = ev?.markets.find((m) => m.sportsMarketType === "moneyline");
    expect(ml?.outcomes).toEqual(["Cavaliers", "Bulls"]);
    expect(ml?.tokenIds).toEqual(["1001", "1002"]);
    expect(ml?.gameStartMs).toBe(Date.parse("2026-12-04T01:00:00Z"));
  });
  it("groups the three soccer result markets", () => {
    const [ev] = groupMarketsByEvent(fx("markets-soccer").markets);
    expect(ev?.markets.map((m) => m.groupItemTitle)).toEqual([
      "SV 07 Elversberg",
      "Draw (SV 07 Elversberg vs. VfB Stuttgart)",
      "VfB Stuttgart",
    ]);
  });
  it("drops malformed markets and fails closed on missing flags", () => {
    const base = fx("markets-nba").markets[0];
    expect(parseMarket({ ...base, outcomes: "not json" })).toBeNull();
    expect(parseMarket({ ...base, clobTokenIds: '["1"]' })).toBeNull();
    expect(parseMarket({ ...base, clobTokenIds: '["0xabc", "2"]' })).toBeNull();
    const noFlags = parseMarket({ ...base, closed: undefined, acceptingOrders: undefined });
    expect(noFlags?.closed).toBe(true);
    expect(noFlags?.acceptingOrders).toBe(false);
  });
  it("parseEvent keeps the event's closed flag", () => {
    const e = parseEvent({ slug: "nba-x-y-2025-01-01", title: "X vs. Y", closed: true, markets: [] });
    expect(e?.closed).toBe(true);
    expect(parseEvent({ title: "no slug" })).toBeNull();
  });
});

describe("parseBook", () => {
  it("takes the best bid and ask whatever the order", () => {
    const b = parseBook(fx("book"), "1001");
    expect(b).toMatchObject({ bid: 0.6, bidSize: 250, ask: 0.62, askSize: 120, bookTsMs: 1796340000000 });
  });
  it("refuses a book for another token, a crossed book and prices outside (0, 1)", () => {
    expect(() => parseBook(fx("book"), "9999")).toThrow(/different token/);
    expect(() =>
      parseBook(
        { ...fx("book"), bids: [{ price: "0.7", size: "1" }], asks: [{ price: "0.6", size: "1" }] },
        "1001",
      ),
    ).toThrow(/crossed/);
    expect(() => parseBook({ ...fx("book"), asks: [{ price: "1.5", size: "1" }] }, "1001")).toThrow();
    expect(() => parseBook({ asset_id: "1001" }, "1001")).toThrow(/malformed/);
  });
  it("empty side is null", () => {
    expect(parseBook({ ...fx("book"), asks: [] }, "1001").ask).toBeNull();
  });
});

describe("parseTeams", () => {
  it("keeps names and abbreviations only", () => {
    expect(
      parseTeams([
        { name: "Bulls", abbreviation: "chi", alias: "Bulls", logo: "x", record: "1-0" },
        { nope: 1 },
      ]),
    ).toEqual([{ name: "Bulls", abbreviation: "chi", alias: "Bulls" }]);
    expect(parseTeams("x")).toEqual([]);
  });
});

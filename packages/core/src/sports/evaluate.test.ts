import { describe, expect, it } from "vitest";
import {
  EVIDENCE_NOT_PROOF,
  evaluateWorldSportsMarket,
  type PolymarketQuote,
  type SportsReference,
  type WorldSportsEvalMarket,
} from "./evaluate.js";
import {
  KNOWN_WORLD_SPORTS_RULES,
  POLYMARKET_RULES_UNVERIFIED,
  sportsSettlementCheck,
  type WorldSportsRules,
} from "./settlement.js";

// Synthetic Polymarket quotes (hand-made, not Polymarket data).
const NOW = Date.parse("2026-12-04T00:00:00Z");
const START = Date.parse("2026-12-04T01:00:00Z");

const world = (over: Partial<WorldSportsEvalMarket> = {}): WorldSportsEvalMarket => ({
  ticker: "WXNBA-26DEC04CLECHI-CBUL",
  status: "active",
  closeTimeSec: Date.parse("2026-12-04T06:00:00Z") / 1000,
  fractionalTrading: true,
  book: {
    yes: { bid: 0.3, ask: 0.33, bidQty: 100, askQty: 100, tsSec: NOW / 1000 - 2 },
    no: { bid: 0.6, ask: 0.64, bidQty: 100, askQty: 100, tsSec: NOW / 1000 - 2 },
  },
  readAtMs: NOW - 1000,
  source: "World MCP (via PayBox), passed by agent",
  title: "CHI Bulls",
  ...over,
});

const q = (
  worldTicker: string,
  label: string,
  bid: number,
  ask: number,
  extra: Partial<PolymarketQuote> = {},
): PolymarketQuote => ({
  worldTicker,
  label,
  draw: false,
  bid,
  ask,
  bookTsMs: NOW - 5_000,
  fetchedAtMs: NOW - 4_000,
  source: "Polymarket CLOB book (synthetic)",
  ...extra,
});

const twoWay = (quotes?: PolymarketQuote[]): SportsReference => ({
  slug: "nba-cle-chi-2026-12-03",
  gameStartMs: START,
  matchConfidence: 1,
  matchReason: "test",
  quotes: quotes ?? [
    q("WXNBA-26DEC04CLECHI-CCAV", "Cavaliers", 0.62, 0.63),
    q("WXNBA-26DEC04CLECHI-CBUL", "Bulls", 0.37, 0.38),
  ],
});

const params = { stakeUsd: 10, nowMs: NOW };

describe("evaluateWorldSportsMarket", () => {
  it("two-way: fair equals a hand de-vig of the mids", () => {
    const ev = evaluateWorldSportsMarket(world(), twoWay(), params);
    // mids 0.625 and 0.375, sum 1.0 → Bulls fair 0.375
    const hand = 0.375 / (0.625 + 0.375);
    expect(ev.fair?.yes).toBeCloseTo(hand, 12);
    expect(ev.fair?.no).toBeCloseTo(1 - hand, 12);
    if (ev.fair?.method !== "devig-proportional") throw new Error("method");
    expect(ev.fair.devig).toMatch(/proportional/);
    expect(ev.fair.note).toBe(EVIDENCE_NOT_PROOF);
    for (const o of ev.fair.reference.outcomes) expect(o.spread).toBeCloseTo(0.01, 12);
    // YES ask 0.33 vs fair 0.375 → edge 0.045 ≥ 0.02; fees unverified → shown, not staked
    expect(ev.verdict).toBe("edge-yes");
    expect(ev.sides.yes?.netEdgePerContract).toBeCloseTo(0.045, 9);
    expect(ev.suggestedStakeUsd).toBe(0);
    expect(ev.reasons.join(" ")).toMatch(/stake withheld: fees unverified/);
    expect(ev.assumptions).toContain(EVIDENCE_NOT_PROOF);
    expect(ev.inputs.some((i) => i.name === "Polymarket Bulls ask" && i.source.includes("Polymarket"))).toBe(
      true,
    );
  });

  it("two-way with an overround: proportional de-vig", () => {
    const ev = evaluateWorldSportsMarket(
      world(),
      twoWay([
        q("WXNBA-26DEC04CLECHI-CCAV", "Cavaliers", 0.64, 0.66),
        q("WXNBA-26DEC04CLECHI-CBUL", "Bulls", 0.4, 0.42),
      ]),
      params,
    );
    expect(ev.fair?.yes).toBeCloseTo(0.41 / (0.65 + 0.41), 12);
  });

  it("three-way soccer: draw and both teams de-vigged together", () => {
    const m = world({ ticker: "WXBUNDESLIGA-26DEC061630VSTUELVE-DRAW" });
    const ref: SportsReference = {
      ...twoWay(),
      slug: "bun-elv-stu-2026-12-06",
      quotes: [
        q("WXBUNDESLIGA-26DEC061630VSTUELVE-ELVE", "SV 07 Elversberg", 0.26, 0.27),
        q("WXBUNDESLIGA-26DEC061630VSTUELVE-DRAW", "Draw", 0.21, 0.22, { draw: true }),
        q("WXBUNDESLIGA-26DEC061630VSTUELVE-VSTU", "VfB Stuttgart", 0.51, 0.52),
      ],
    };
    const ev = evaluateWorldSportsMarket(m, ref, params);
    const sum = 0.265 + 0.215 + 0.515;
    expect(ev.fair?.yes).toBeCloseTo(0.215 / sum, 12);
    if (ev.fair?.method !== "devig-proportional") throw new Error("method");
    expect(ev.fair.reference.outcomes.reduce((a, o) => a + o.fair, 0)).toBeCloseTo(1, 12);
  });

  it("fees verified but World rules unverified: stake withheld", () => {
    const ev = evaluateWorldSportsMarket(world(), twoWay(), { ...params, protocolFeePerContract: 0 });
    expect(ev.verdict).toBe("edge-yes");
    expect(ev.suggestedStakeUsd).toBe(0);
    expect(ev.stakeWithheld).toContain("World settlement rules not verified");
    expect(ev.reasons).toContain("stake withheld: World settlement rules not verified");
    expect(ev.assumptions).toContain(POLYMARKET_RULES_UNVERIFIED);
  });

  describe("settlement rules (NHL verified text)", () => {
    const nhlRule = KNOWN_WORLD_SPORTS_RULES[0] as (typeof KNOWN_WORLD_SPORTS_RULES)[number];
    const T = "WXNHL-26DEC04BUFCGY-BSAB";
    const nhl = (rules: Partial<WorldSportsRules> = {}) =>
      world({
        ticker: T,
        title: "BUF Sabres",
        rules: {
          primary: nhlRule.primary,
          secondary: nhlRule.secondary,
          candidate: "BUF Sabres",
          homeOrAway: "away",
          ...rules,
        },
      });
    const ref = (homeAway: "home" | "away" | null = "away"): SportsReference => ({
      ...twoWay([q(T, "Sabres", 0.37, 0.38), q("WXNHL-26DEC04BUFCGY-CFLA", "Flames", 0.62, 0.63)]),
      homeAway: { [T]: homeAway },
    });
    const pf = { ...params, protocolFeePerContract: 0 };

    it("verified rule, candidate and home/away agree, fees verified: stake suggested", () => {
      const ev = evaluateWorldSportsMarket(nhl(), ref(), pf);
      expect(ev.verdict).toBe("edge-yes");
      expect(ev.stakeWithheld).toBeUndefined();
      expect(ev.suggestedStakeUsd).toBeGreaterThan(0);
      expect(ev.assumptions).toContain("World settles on the full game incl. overtime (rule text verified)");
      expect(ev.assumptions).toContain(
        "Polymarket moneyline assumed to settle on the full game incl. overtime",
      );
      expect(ev.assumptions).toContain(POLYMARKET_RULES_UNVERIFIED);
    });
    it("a changed rule text withholds the stake", () => {
      const ev = evaluateWorldSportsMarket(nhl({ primary: `${nhlRule.primary} In regulation.` }), ref(), pf);
      expect(ev.suggestedStakeUsd).toBe(0);
      expect(ev.stakeWithheld).toEqual(["World settlement rules not verified"]);
    });
    it("candidate other than the market title refuses the reference", () => {
      const ev = evaluateWorldSportsMarket(nhl({ candidate: "CAL Flames" }), ref(), pf);
      expect(ev.verdict).toBe("not-actionable");
      expect(ev.reasons[0]).toMatch(/^no reference price: World rule candidate "CAL Flames"/);
    });
    it("home/away disagreement refuses; unknown home/away withholds", () => {
      const bad = evaluateWorldSportsMarket(nhl(), ref("home"), pf);
      expect(bad.verdict).toBe("not-actionable");
      expect(bad.reasons[0]).toMatch(/home\/away disagree/);
      const unknown = evaluateWorldSportsMarket(nhl({ homeOrAway: null }), ref(), pf);
      expect(unknown.suggestedStakeUsd).toBe(0);
      expect(unknown.stakeWithheld?.[0]).toMatch(/no home_or_away/);
      const pmUnknown = evaluateWorldSportsMarket(nhl(), ref(null), pf);
      expect(pmUnknown.stakeWithheld?.[0]).toMatch(/Polymarket did not list/);
    });
  });

  it("NFL: stake withheld, ties possible", () => {
    const c = sportsSettlementCheck({
      series: "WXNFL",
      marketTitle: "KC Chiefs",
      draw: false,
      rules: {
        primary: "Resolves Yes if {candidate} wins.",
        secondary: "",
        candidate: "KC Chiefs",
        homeOrAway: "home",
      },
      pmHomeAway: "home",
    });
    expect(c.refuse).toBeNull();
    expect(c.withheld[0]).toMatch(/NFL games can tie/);
  });

  it("UCL verified text: 90 minutes on both sides; draw market skips home/away", () => {
    const ucl = KNOWN_WORLD_SPORTS_RULES[1] as (typeof KNOWN_WORLD_SPORTS_RULES)[number];
    const c = sportsSettlementCheck({
      series: "WXUCL",
      marketTitle: "Draw",
      draw: true,
      rules: { primary: ucl.primary, secondary: ucl.secondary, candidate: "Draw", homeOrAway: null },
      pmHomeAway: undefined,
    });
    expect(c).toMatchObject({ refuse: null, withheld: [] });
    expect(c.notes).toContain("World settles on the 90 minutes plus stoppage time (rule text verified)");
  });

  it("no match → no reference price", () => {
    const ev = evaluateWorldSportsMarket(world(), { noReference: "ambiguous: a, b all match" }, params);
    expect(ev.verdict).toBe("not-actionable");
    expect(ev.reasons[0]).toBe("no reference price: ambiguous: a, b all match");
    expect(ev.fair).toBeNull();
  });

  it("in-play refused", () => {
    const ev = evaluateWorldSportsMarket(world(), twoWay(), { ...params, nowMs: START });
    expect(ev.verdict).toBe("not-actionable");
    expect(ev.reasons[0]).toMatch(/^in-play not supported/);
  });

  it("Polymarket quote older than 60 s → stale (numbers still shown)", () => {
    const old = twoWay().quotes.map((x) => ({ ...x, bookTsMs: NOW - 61_000 }));
    const ev = evaluateWorldSportsMarket(world(), twoWay(old), params);
    expect(ev.verdict).toBe("stale");
    expect(ev.reasons.join(" ")).toMatch(/stale reference: Polymarket 61000 ms old, limit 60000 ms/);
    expect(ev.fair).not.toBeNull();
    expect(ev.suggestedStakeUsd).toBe(0);
  });

  it("stale World data", () => {
    const ev = evaluateWorldSportsMarket(world({ readAtMs: NOW - 400_000 }), twoWay(), params);
    expect(ev.verdict).toBe("stale");
  });

  it("unusable Polymarket books → no reference price", () => {
    const one = twoWay([
      q("WXNBA-26DEC04CLECHI-CCAV", "Cavaliers", 0.62, 0.63),
      { ...q("WXNBA-26DEC04CLECHI-CBUL", "Bulls", 0.37, 0.38), bid: null },
    ]);
    expect(evaluateWorldSportsMarket(world(), one, params).reasons[0]).toMatch(/one-sided/);
    const wide = twoWay([
      q("WXNBA-26DEC04CLECHI-CCAV", "Cavaliers", 0.5, 0.75),
      q("WXNBA-26DEC04CLECHI-CBUL", "Bulls", 0.25, 0.5),
    ]);
    expect(evaluateWorldSportsMarket(world(), wide, params).reasons[0]).toMatch(/spread 0.250/);
    const incoherent = twoWay([
      q("WXNBA-26DEC04CLECHI-CCAV", "Cavaliers", 0.7, 0.72),
      q("WXNBA-26DEC04CLECHI-CBUL", "Bulls", 0.5, 0.52),
    ]);
    expect(evaluateWorldSportsMarket(world(), incoherent, params).reasons[0]).toMatch(/mids sum to 1.220/);
    const unlinked = twoWay([q("WXNBA-OTHER-A", "A", 0.5, 0.51), q("WXNBA-OTHER-B", "B", 0.49, 0.5)]);
    expect(evaluateWorldSportsMarket(world(), unlinked, params).reasons[0]).toMatch(/not linked/);
  });

  it("closed or past close", () => {
    expect(evaluateWorldSportsMarket(world({ status: "inactive" }), twoWay(), params).verdict).toBe(
      "not-actionable",
    );
    expect(
      evaluateWorldSportsMarket(world(), twoWay(), { ...params, nowMs: Date.parse("2026-12-04T06:00:00Z") })
        .reasons[0],
    ).toMatch(/past its close/);
  });

  it("no edge when World asks sit at fair", () => {
    const m = world({
      book: {
        yes: { bid: 0.36, ask: 0.38, bidQty: 100, askQty: 100, tsSec: NOW / 1000 - 2 },
        no: { bid: 0.6, ask: 0.64, bidQty: 100, askQty: 100, tsSec: NOW / 1000 - 2 },
      },
    });
    expect(evaluateWorldSportsMarket(m, twoWay(), params).verdict).toBe("no-edge");
  });
});

import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsImport from "ajv-formats";
import { describe, expect, it } from "vitest";
import { buildIdeas, type EdgeParams, fairValueUpDown } from "./edge.js";
import type { FairValue, Market, Quote } from "./types.js";

const addFormats = addFormatsImport as unknown as typeof addFormatsImport.default;
const schema = JSON.parse(
  readFileSync(
    new URL("../../../specs/001-world-fair-value/contracts/idea.schema.json", import.meta.url),
    "utf8",
  ),
);
const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
addFormats(ajv);
const validateIdea = ajv.compile(schema);

const NOW = Date.parse("2026-12-02T18:20:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

const market: Market = {
  ticker: "WXBTC60M-26DEC021900-60",
  seriesTicker: "WXBTC60M",
  variant: "updown",
  asset: "BTC",
  windowMinutes: 60,
  openTime: "2026-12-02T18:00:00.000Z",
  closeTime: "2026-12-02T19:00:00.000Z", // 40 min left
  openPriceUsd: 67_600,
  outcomes: [
    { name: "YES", mint: "Y" },
    { name: "NO", mint: "N" },
  ],
  status: "active",
};

const quotes: Quote[] = [
  { mint: "Y", bid: 0.51, ask: 0.53, bidSize: 10, askSize: 10, source: "world", fetchedAt: iso(NOW - 1000) },
  { mint: "N", bid: 0.37, ask: 0.39, bidSize: 10, askSize: 10, source: "world", fetchedAt: iso(NOW - 1000) },
];

const fairValue: FairValue = {
  marketTicker: market.ticker,
  method: "updown-lognormal-twap",
  probabilities: { YES: 0.6, NO: 0.4 },
  inputs: [{ value: 67_800, source: "phoenix", fetchedAt: iso(NOW - 2000), label: "Phoenix BTC mark (USD)" }],
};

const params: EdgeParams = {
  platformFeeScale: 40, // k = 0.04
  protocolFeePerContract: 0.005,
  slippagePerContract: 0.005,
  bankroll: 1000,
  maxStake: 50,
  maxBankrollShare: 0.05,
};

const run = (over: Partial<Parameters<typeof buildIdeas>[0]> = {}) =>
  buildIdeas({ market, quotes, fairValue, params, nowMs: NOW, ...over });
const byOutcome = (ideas: ReturnType<typeof run>, name: string) => {
  const idea = ideas.find((i) => i.outcome === name);
  if (!idea) throw new Error(`no idea for ${name}`);
  return idea;
};

describe("buildIdeas", () => {
  it("computes gross, fees and net edge; YES ok, NO below threshold", () => {
    const ideas = run();
    expect(ideas).toHaveLength(2);
    const yes = byOutcome(ideas, "YES");
    // platform fee 0.04 · 0.53 · 0.47 = 0.009964; total = 0.005 + 0.009964 + 0.005
    expect(yes.grossEdge).toBeCloseTo(0.07, 12);
    expect(yes.fees.worldPlatform).toBeCloseTo(0.009964, 12);
    expect(yes.fees.total).toBeCloseTo(0.019964, 12);
    expect(yes.netEdge).toBeCloseTo(0.050036, 12);
    expect(yes.netEdge).toBe((yes.grossEdge ?? Number.NaN) - yes.fees.total);
    expect(yes.reason).toBe("ok");
    expect(yes.actionable).toBe(true);
    expect(yes.id).toBe(`${market.ticker}:YES:buy`);
    expect(yes.suggestedStakeCash).toBeGreaterThan(0);
    expect(yes.suggestedStakeCash).toBeLessThanOrEqual(50);
    expect(yes.kellyFraction).toBeCloseTo(yes.suggestedStakeCash / 1000, 12);
    expect(yes.inputs.map((i) => i.label)).toContain("World YES ask");

    const no = byOutcome(ideas, "NO");
    expect(no.grossEdge).toBeCloseTo(0.01, 12);
    expect(no.reason).toBe("below-threshold");
    expect(no.actionable).toBe(false);
    expect(no.suggestedStakeCash).toBe(0);
    expect(no.kellyFraction).toBe(0);
  });

  it("flags an unconfirmed protocol fee as unverified", () => {
    const { protocolFeePerContract: _omit, ...rest } = params;
    const yes = byOutcome(run({ params: rest }), "YES");
    expect(yes.fees.worldProtocol).toBe(0);
    expect(yes.fees.unverified).toEqual(["worldProtocol"]);
  });

  it("fixture data is never actionable but keeps numbers; default is live", () => {
    const yes = byOutcome(run({ params: { ...params, dataMode: "fixture" } }), "YES");
    expect(yes.dataMode).toBe("fixture");
    expect(yes.reason).toBe("fixture-data");
    expect(yes.actionable).toBe(false);
    expect(yes.suggestedStakeCash).toBe(0);
    expect(yes.netEdge).toBeCloseTo(0.050036, 12);
    expect(byOutcome(run(), "YES").dataMode).toBe("live");
    // market-closed outranks fixture-data
    const closed = run({
      market: { ...market, status: "closed" },
      params: { ...params, dataMode: "fixture" },
    });
    expect(byOutcome(closed, "YES").reason).toBe("market-closed");
  });

  it("unverified fees block actionability; explicit protocol fee 0 can be ok", () => {
    const { protocolFeePerContract: _omit, ...rest } = params;
    const yes = byOutcome(run({ params: rest }), "YES");
    expect(yes.reason).toBe("unverified-fees");
    expect(yes.actionable).toBe(false);
    expect(yes.grossEdge).toBeCloseTo(0.07, 12);
    expect(yes.netEdge).not.toBeNull();
    expect(yes.suggestedStakeCash).toBe(0);
    const explicit = byOutcome(run({ params: { ...params, protocolFeePerContract: 0 } }), "YES");
    expect(explicit.fees.unverified).toEqual([]);
    expect(explicit.reason).toBe("ok");
    expect(explicit.actionable).toBe(true);
  });

  it("no-open-price wins over everything", () => {
    const ideas = run({
      market: { ...market, openPriceUsd: null, closeTime: iso(NOW + 10_000) },
      quotes: [],
      fairValue: null,
    });
    for (const i of ideas) {
      expect(i.reason).toBe("no-open-price");
      expect(i.actionable).toBe(false);
    }
  });

  it("too-close-to-expiry below minSecondsToExpiry, keeps numbers", () => {
    const yes = byOutcome(run({ market: { ...market, closeTime: iso(NOW + 179_000) } }), "YES");
    expect(yes.reason).toBe("too-close-to-expiry");
    expect(yes.grossEdge).toBeCloseTo(0.07, 12);
    expect(yes.suggestedStakeCash).toBe(0);
  });

  it("too-close-to-expiry uses the TWAP window when it is longer", () => {
    const p = { ...params, minSecondsToExpiry: 10, twapSec: 60 };
    expect(
      byOutcome(run({ params: p, market: { ...market, closeTime: iso(NOW + 59_000) } }), "YES").reason,
    ).toBe("too-close-to-expiry");
    expect(
      byOutcome(run({ params: p, market: { ...market, closeTime: iso(NOW + 61_000) } }), "YES").reason,
    ).toBe("ok");
  });

  it("market-closed wins over everything, keeps numbers", () => {
    for (const status of ["closed", "resolved"] as const) {
      const ideas = run({ market: { ...market, status, openPriceUsd: null }, quotes: [], fairValue: null });
      for (const i of ideas) expect(i.reason).toBe("market-closed");
    }
    const yes = byOutcome(run({ market: { ...market, status: "closed" } }), "YES");
    expect(yes.reason).toBe("market-closed");
    expect(yes.grossEdge).toBeCloseTo(0.07, 12);
    expect(yes.actionable).toBe(false);
  });

  it("no-ask when the outcome has no ask or no quote", () => {
    const first = quotes[0] as Quote;
    const ideas = run({ quotes: [{ ...first, ask: null }] });
    for (const i of ideas) {
      expect(i.reason).toBe("no-ask");
      expect(i.price).toBeNull();
      expect(i.grossEdge).toBeNull();
      expect(i.netEdge).toBeNull();
      expect(i.fairProbability).not.toBeNull();
      // fees still present: protocol + slippage, no platform fee without a price
      expect(i.fees.total).toBeCloseTo(0.01, 12);
    }
  });

  it("stale-input when the quote or the reference is too old", () => {
    const oldQuotes = quotes.map((q) => ({ ...q, fetchedAt: iso(NOW - 6000) }));
    expect(byOutcome(run({ quotes: oldQuotes }), "YES").reason).toBe("stale-input");
    const oldFair: FairValue = {
      ...fairValue,
      inputs: [{ ...(fairValue.inputs[0] as FairValue["inputs"][number]), fetchedAt: iso(NOW - 11_000) }],
    };
    const yes = byOutcome(run({ fairValue: oldFair }), "YES");
    expect(yes.reason).toBe("stale-input");
    expect(yes.actionable).toBe(false);
    expect(yes.netEdge).toBeCloseTo(0.050036, 12);
  });

  it("no-reference when there is no fair value for the outcome", () => {
    for (const i of run({ fairValue: null })) {
      expect(i.reason).toBe("no-reference");
      expect(i.fairProbability).toBeNull();
      expect(i.grossEdge).toBeNull();
      expect(i.netEdge).toBeNull();
      expect(i.price).not.toBeNull();
      expect(i.fees.worldPlatform).toBeGreaterThan(0);
    }
    const partial: FairValue = { ...fairValue, probabilities: { YES: 0.6 } };
    expect(byOutcome(run({ fairValue: partial }), "NO").reason).toBe("no-reference");
  });

  it("handles ask of 0 and 1 without dividing by zero", () => {
    const ideas = run({
      quotes: [
        { ...(quotes[0] as Quote), ask: 1 },
        { ...(quotes[1] as Quote), ask: 0 },
      ],
    });
    for (const i of ideas) {
      expect(Number.isFinite(i.netEdge ?? Number.NaN)).toBe(true);
      expect(Number.isFinite(i.suggestedStakeCash)).toBe(true);
    }
    expect(byOutcome(ideas, "YES").reason).toBe("below-threshold");
  });

  it("every reason code validates against idea.schema.json", () => {
    const cases = [
      run(),
      run({ market: { ...market, openPriceUsd: null }, fairValue: null }),
      run({ market: { ...market, closeTime: iso(NOW + 30_000) } }),
      run({ quotes: [] }),
      run({ quotes: quotes.map((q) => ({ ...q, fetchedAt: iso(NOW - 60_000) })) }),
      run({ fairValue: null }),
      run({ market: { ...market, status: "resolved" } }),
      run({ params: { ...params, dataMode: "fixture" } }),
      run({ params: { ...params, protocolFeePerContract: undefined } }),
    ].flat();
    const reasons = new Set(cases.map((i) => i.reason));
    expect([...reasons].sort()).toEqual(
      [
        "below-threshold",
        "fixture-data",
        "market-closed",
        "no-ask",
        "no-open-price",
        "no-reference",
        "ok",
        "stale-input",
        "too-close-to-expiry",
        "unverified-fees",
      ].sort(),
    );
    for (const idea of cases) {
      const ok = validateIdea(JSON.parse(JSON.stringify(idea)));
      expect(validateIdea.errors ?? []).toEqual([]);
      expect(ok).toBe(true);
      if (idea.actionable) expect(idea.reason).toBe("ok");
    }
  });
});

describe("fairValueUpDown", () => {
  // Alternating ±0.1% 1-minute moves; the last bar is still forming and must be ignored.
  const lastStart = NOW - 90_000; // newest closed candle ended 30 s ago
  const candles = Array.from({ length: 120 }, (_, i) => ({
    t: lastStart - (119 - i) * 60_000,
    c: 67_700 * (i % 2 === 0 ? 1 : 1.001),
    isFinal: true,
  }));
  const snap = { markPrice: 67_800, fetchedAt: iso(NOW - 1500) };

  it("prices YES above 0.5 when mark is above open, with sourced inputs", () => {
    const fv = fairValueUpDown({ market, phoenixSnapshot: snap, candles1m: candles, nowMs: NOW });
    expect(fv).not.toBeNull();
    const p = fv?.probabilities ?? {};
    expect(p.YES).toBeGreaterThan(0.5);
    expect((p.YES ?? 0) + (p.NO ?? 0)).toBeCloseTo(1, 12);
    expect(fv?.method).toBe("updown-lognormal-twap");
    expect(fv?.inputs.map((i) => i.source)).toEqual(["phoenix", "world", "model", "model"]);
    expect(fv?.inputs[0]?.fetchedAt).toBe(snap.fetchedAt);
    expect(fv?.inputs[3]?.value).toBe(2400);
    expect(fv?.inputs[1]?.static).toBe(true);
    expect(fv?.inputs.filter((i) => i.static)).toHaveLength(1);
  });

  it("an old open price (static) does not make the idea stale; an old mark does", () => {
    const hourAgo = iso(NOW - 3_600_000);
    const fv = fairValueUpDown({
      market,
      phoenixSnapshot: snap,
      candles1m: candles,
      nowMs: NOW,
      marketFetchedAt: hourAgo,
    });
    expect(fv?.inputs[1]?.fetchedAt).toBe(hourAgo);
    expect(byOutcome(run({ fairValue: fv }), "YES").reason).not.toBe("stale-input");
    const oldMark = fairValueUpDown({
      market,
      phoenixSnapshot: { ...snap, fetchedAt: iso(NOW - 11_000) },
      candles1m: candles,
      nowMs: NOW,
    });
    expect(byOutcome(run({ fairValue: oldMark }), "YES").reason).toBe("stale-input");
  });

  it("ignores the non-final candle", () => {
    const base = fairValueUpDown({ market, phoenixSnapshot: snap, candles1m: candles, nowMs: NOW });
    const withForming = fairValueUpDown({
      market,
      phoenixSnapshot: snap,
      candles1m: [...candles, { t: lastStart + 60_000, c: 90_000, isFinal: false }],
      nowMs: NOW,
    });
    expect(withForming?.probabilities.YES).toBe(base?.probabilities.YES);
  });

  it("returns null without an open price or with too few final candles", () => {
    expect(
      fairValueUpDown({
        market: { ...market, openPriceUsd: null },
        phoenixSnapshot: snap,
        candles1m: candles,
        nowMs: NOW,
      }),
    ).toBeNull();
    expect(
      fairValueUpDown({ market, phoenixSnapshot: snap, candles1m: candles.slice(0, 2), nowMs: NOW }),
    ).toBeNull();
  });

  it("stale candle history gives no fair value (no-reference)", () => {
    const old = candles.map((c) => ({ ...c, t: c.t - 120_001 + 30_000 }));
    // newest ends 30 s ago + shifted back: 120.001 s old -> stale
    const fv = fairValueUpDown({ market, phoenixSnapshot: snap, candles1m: old, nowMs: NOW });
    expect(fv).toBeNull();
    expect(byOutcome(run({ fairValue: fv }), "YES").reason).toBe("no-reference");
    const edge = candles.map((c) => ({ ...c, t: c.t - 90_000 })); // ended exactly 120 s ago: still ok
    expect(fairValueUpDown({ market, phoenixSnapshot: snap, candles1m: edge, nowMs: NOW })).not.toBeNull();
  });

  it("a gap in the 1-minute series gives no fair value", () => {
    const gappy = candles.map((c, i) => (i < 60 ? { ...c, t: c.t - 60_000 } : c));
    const fv = fairValueUpDown({ market, phoenixSnapshot: snap, candles1m: gappy, nowMs: NOW });
    expect(fv).toBeNull();
    expect(byOutcome(run({ fairValue: fv }), "YES").reason).toBe("no-reference");
  });

  it("uses only the last volLookback closed candles; sigma input is dated at the newest candle end", () => {
    const fv = fairValueUpDown({
      market,
      phoenixSnapshot: snap,
      candles1m: candles,
      nowMs: NOW,
      volLookback: 30,
    });
    const sigma = fv?.inputs[2];
    expect(sigma?.fetchedAt).toBe(iso(NOW - 30_000));
    expect(sigma?.label).toContain("30");
    expect(sigma?.source).toBe("model");
  });

  it("feeds buildIdeas end to end and validates", () => {
    const fv = fairValueUpDown({ market, phoenixSnapshot: snap, candles1m: candles, nowMs: NOW });
    for (const idea of run({ fairValue: fv })) expect(validateIdea(idea)).toBe(true);
  });
});

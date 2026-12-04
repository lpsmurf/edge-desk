import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createHandlers, SPORTS_NO_TICKET, type SportsReferenceSource } from "./handlers.js";

// World side: the recorded World game (verbatim, 2026-12-03); the market/orderbook objects are built from
// it in world_get_markets / world_orderbook shape. Polymarket side: a SYNTHETIC reference (no network).
interface Recorded {
  eventTicker: string;
  seriesTicker: string;
  title: string;
  status: string;
  markets: {
    ticker: string;
    title: string;
    closeTime: number;
    status: string;
    yesMint: string;
    noMint: string;
  }[];
}
const games = (
  JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL("../../../packages/venue-world/fixtures/mcp/sports/world-games.json", import.meta.url),
      ),
      "utf8",
    ),
  ) as { events: Recorded[] }
).events;
const event = games.find((e) => e.eventTicker === "WXNBA-26DEC07LACMIN") as Recorded;
const own = event.markets.find((m) => m.title === "LA Clippers") as Recorded["markets"][number];
const other = event.markets.find((m) => m !== own) as Recorded["markets"][number];

const NOW = Date.parse("2026-12-06T20:00:00Z");
const START = Date.parse("2026-12-07T03:00:00Z");
const input = (over: Record<string, unknown> = {}) => ({
  market: {
    ticker: own.ticker,
    eventTicker: event.eventTicker,
    title: own.title,
    status: "active",
    marketType: "binary",
    openTime: own.closeTime - 7 * 86400,
    closeTime: own.closeTime,
    fractionalTradingEnabled: true,
    accounts: { CASH: { yesMint: own.yesMint, noMint: own.noMint } },
  },
  orderbook: {
    yesMint: own.yesMint,
    noMint: own.noMint,
    yes: { ts: NOW / 1000 - 1, slotId: 1, bid: 0.4, ask: 0.42, bidQty: 50, askQty: 50 },
    no: { ts: NOW / 1000 - 1, slotId: 1, bid: 0.55, ask: 0.58, bidQty: 50, askQty: 50 },
  },
  read_at: new Date(NOW - 1000).toISOString(),
  stakeUsd: 10,
  event,
  ...over,
});

const synthetic: SportsReferenceSource = async (game) => ({
  ok: true,
  match: {
    matched: true,
    slug: "nba-lac-min-2026-12-06",
    confidence: 1,
    reason: "synthetic",
    gameStartMs: START,
    worldKickoffMs: null,
    inPlayFromMs: START,
    outcomes: [],
  },
  reference: {
    slug: "nba-lac-min-2026-12-06",
    gameStartMs: START,
    matchConfidence: 1,
    matchReason: `synthetic for ${game.eventTicker}`,
    quotes: [
      {
        worldTicker: own.ticker,
        label: "Clippers",
        draw: false,
        bid: 0.47,
        ask: 0.48,
        bookTsMs: NOW - 3000,
        fetchedAtMs: NOW - 2000,
        source: "synthetic book",
      },
      {
        worldTicker: other.ticker,
        label: "Timberwolves",
        draw: false,
        bid: 0.52,
        ask: 0.53,
        bookTsMs: NOW - 3000,
        fetchedAtMs: NOW - 2000,
        source: "synthetic book",
      },
    ],
  },
});

const make = (src: SportsReferenceSource = synthetic) =>
  createHandlers(
    async () => {
      throw new Error("no scan");
    },
    undefined,
    undefined,
    undefined,
    async () => {
      throw new Error("Phoenix must not be read for sports");
    },
    () => NOW,
    {},
    src,
  );

describe("evaluate_world_market: sports (spec 016)", () => {
  it("prices a World NBA market from the Polymarket reference and refuses a ticket", async () => {
    const h = make();
    const r = await h.evaluateWorldMarket(input());
    if (!r.ok) throw new Error(r.reason);
    // mids 0.475 / 0.525 → Clippers fair 0.475; World YES ask 0.42 → edge 0.055
    expect(r.evaluation.fair?.yes).toBeCloseTo(0.475, 12);
    expect(r.evaluation.verdict).toBe("edge-yes");
    expect(r.evaluation.suggestedStakeUsd).toBe(0);
    expect(r.notes.join(" ")).toMatch(/evidence, not proof/);
    const prep = await h.prepareWorldOrder({ evaluationId: r.evaluationId });
    expect(prep).toEqual({ status: "refused", reason: SPORTS_NO_TICKET });
  });

  it("needs the World event, and it must agree with the market", async () => {
    const h = make();
    const none = await h.evaluateWorldMarket(input({ event: undefined }));
    expect(none.ok === false && none.reason).toMatch(/sports markets need event/);
    const wrong = await h.evaluateWorldMarket(
      input({ event: games.find((e) => e.eventTicker === "WXNBA-26DEC08BKNCHI") }),
    );
    expect(wrong.ok === false && wrong.reason).toMatch(/different World event/);
    const renamed = await h.evaluateWorldMarket(
      input({ market: { ...input().market, title: "MIN Timberwolves" } }),
    );
    expect(renamed.ok === false && renamed.reason).toMatch(/title disagrees/);
  });

  it("refuses when the event or a sibling market is not active or closes at another time", async () => {
    const h = make();
    const sib = (over: Record<string, unknown>) => ({
      ...event,
      markets: event.markets.map((m) => (m === other ? { ...m, ...over } : m)),
    });
    const inactive = await h.evaluateWorldMarket(input({ event: sib({ status: "inactive" }) }));
    expect(inactive.ok === false && inactive.reason).toMatch(/is "inactive", not active/);
    const closes = await h.evaluateWorldMarket(input({ event: sib({ closeTime: other.closeTime + 60 }) }));
    expect(closes.ok === false && closes.reason).toMatch(/disagree on close time/);
    const ev = await h.evaluateWorldMarket(input({ event: { ...event, status: "finalized" } }));
    expect(ev.ok === false && ev.reason).toMatch(/World event status is "finalized"/);
  });

  it("reads the market's rules: NBA text without its secondary rule withholds, wrong candidate refuses", async () => {
    const h = make();
    const rules = (candidate: string) => ({
      ...input().market,
      rulesPrimary: {
        template: "Resolves Yes if {candidate} wins the {event} NBA game originally scheduled for {date}.",
        tokens: { candidate: { type: "string", value: candidate } },
      },
      metadata: { home_or_away: "away" },
    });
    const ok = await h.evaluateWorldMarket(input({ market: rules("LA Clippers") }));
    if (!ok.ok) throw new Error(ok.reason);
    expect(ok.evaluation.stakeWithheld).toContain("World settlement rules not verified");
    const bad = await h.evaluateWorldMarket(input({ market: rules("MIN Timberwolves") }));
    expect(bad.ok && bad.evaluation.reasons[0]).toMatch(/World rule candidate "MIN Timberwolves"/);
  });

  it("no match or Polymarket down → no reference price", async () => {
    const h = make(async () => ({ ok: false, reason: "no confident match; closest x" }));
    const r = await h.evaluateWorldMarket(input());
    expect(r.ok && r.evaluation.reasons[0]).toBe("no reference price: no confident match; closest x");
    const down = make(async () => {
      throw new Error("timeout");
    });
    const d = await down.evaluateWorldMarket(input());
    expect(d.ok && d.evaluation.reasons[0]).toMatch(/no reference price: Polymarket unavailable/);
  });
});

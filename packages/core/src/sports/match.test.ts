import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HAND_TEAM_ALIASES } from "./aliases.js";
import { leagueForWorldSeries, worldTickerDate } from "./leagues.js";
import { matchWorldGame, type PmGameEvent, type PmMarket, teamScore, type WorldGame } from "./match.js";
import { fuzzyTeamScore, stripCityCode } from "./names.js";
import { GENERATED_TEAM_ALIASES } from "./teams.generated.js";

// Recorded World games (verbatim World MCP output, 2026-12-03). Polymarket counterparts below are
// SYNTHETIC: built in the test from the alias tables, never recorded Polymarket data.
interface Recorded {
  eventTicker: string;
  seriesTicker: string;
  title: string;
  status: string;
  markets: { ticker: string; title: string; closeTime: number; status: string }[];
}
const recorded = (
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL("../../../venue-world/fixtures/mcp/sports/world-games.json", import.meta.url)),
      "utf8",
    ),
  ) as { events: Recorded[] }
).events;
const toGame = (e: Recorded): WorldGame => ({
  seriesTicker: e.seriesTicker,
  eventTicker: e.eventTicker,
  title: e.title,
  status: e.status,
  markets: e.markets.map((m) => ({
    ticker: m.ticker,
    title: m.title,
    closeTimeSec: m.closeTime,
    status: m.status,
  })),
});
const byTicker = (t: string) => toGame(recorded.find((e) => e.eventTicker === t) as Recorded);

const pmName = (league: string, worldTitle: string) =>
  (HAND_TEAM_ALIASES[league]?.[worldTitle] ?? GENERATED_TEAM_ALIASES[league]?.[worldTitle])?.name ??
  worldTitle;

let token = 1;
const mk = (p: Partial<PmMarket>): PmMarket => ({
  slug: "x",
  question: "",
  sportsMarketType: "moneyline",
  gameStartMs: null,
  outcomes: [],
  tokenIds: [],
  groupItemTitle: null,
  closed: false,
  acceptingOrders: true,
  ...p,
});

/** A synthetic Polymarket counterpart of a World game: same teams, start on the ticker date. */
function synthetic(
  game: WorldGame,
  o: { startMs?: number; swap?: boolean; closed?: boolean; slug?: string } = {},
): PmGameEvent {
  const league = leagueForWorldSeries(game.seriesTicker);
  if (!league) throw new Error("unmapped");
  const td = worldTickerDate(game.eventTicker);
  if (!td) throw new Error("no date");
  // As observed live: World closes 4, 6 or 8 h after the start, and the start is on the ticker date.
  const closeMs = Math.min(...game.markets.map((m) => m.closeTimeSec)) * 1000;
  const start =
    o.startMs ??
    [6, 8, 4]
      .map((h) => closeMs - h * 3_600_000)
      .find((t) => new Date(t).toISOString().slice(0, 10) === td.date) ??
    closeMs - 6 * 3_600_000;
  const teams = game.markets
    .filter((m) => !m.ticker.endsWith("-DRAW"))
    .map((m) => pmName(league.polymarket, m.title));
  if (o.swap) teams.reverse();
  const slug = o.slug ?? `${league.polymarket}-a-b-${td.date}`;
  const markets = league.threeWay
    ? [
        ...teams.map((t) =>
          mk({
            slug: `${slug}-${t}`,
            groupItemTitle: t,
            outcomes: ["Yes", "No"],
            tokenIds: [String(token++), String(token++)],
            gameStartMs: start,
          }),
        ),
        mk({
          slug: `${slug}-draw`,
          groupItemTitle: `Draw (${teams.join(" vs. ")})`,
          outcomes: ["Yes", "No"],
          tokenIds: [String(token++), String(token++)],
          gameStartMs: start,
        }),
      ]
    : [
        mk({ slug, outcomes: teams, tokenIds: [String(token++), String(token++)], gameStartMs: start }),
        mk({
          slug: `${slug}-spread`,
          sportsMarketType: "spreads",
          outcomes: teams,
          tokenIds: ["8", "9"],
          gameStartMs: start,
        }),
      ];
  return { slug, title: teams.join(" vs. "), closed: o.closed ?? false, markets };
}

describe("worldTickerDate", () => {
  it("reads dates and soccer kickoff times", () => {
    expect(worldTickerDate("WXNBA-26DEC04CLECHI")).toEqual({ date: "2026-12-04", time: null });
    expect(worldTickerDate("WXEPL-26DEC061400FULHEVER")).toEqual({ date: "2026-12-06", time: "14:00" });
    expect(worldTickerDate("WXNCAAMBB-26DEC03PTIG2VCAT")).toEqual({ date: "2026-12-03", time: null });
    expect(worldTickerDate("WXNBA-26FEB30AAABBB")).toBeNull();
    expect(worldTickerDate("WXUFCFIGHT-261114ALATJDIA")).toBeNull();
  });
});

describe("team names", () => {
  it("fuzzy scores", () => {
    expect(stripCityCode("CHI Bulls")).toBe("Bulls");
    expect(fuzzyTeamScore("CHI Bulls", "Bulls")).toBe(1);
    expect(fuzzyTeamScore("Princeton", "Princeton Tigers")).toBe(0.9);
    expect(fuzzyTeamScore("Elversberg", "SV 07 Elversberg")).toBe(0.9);
    expect(fuzzyTeamScore("Duke", "Duke Blue Devils")).toBe(0.85);
    expect(fuzzyTeamScore("Texas", "Texas A&M Aggies")).toBeLessThan(0.85);
    expect(fuzzyTeamScore("Fenerbahce", "Fenerbahçe SK")).toBe(0.9);
  });
  it("a known alias that names another team is capped below threshold", () => {
    expect(teamScore("cbb", "Alabama", "Alabama Crimson Tide")).toBe(1);
    expect(teamScore("cbb", "Alabama", "Alabama State Hornets")).toBeLessThan(0.85);
  });
});

describe("matchWorldGame on recorded World games with synthetic Polymarket counterparts", () => {
  const open = recorded.filter(
    (e) => e.status !== "finalized" && leagueForWorldSeries(e.seriesTicker) !== null,
  );

  it("matches every open recorded game to its own counterpart among all others", () => {
    const games = open.map(toGame);
    const candidates = games.map((g, i) =>
      synthetic(g, { slug: `${leagueForWorldSeries(g.seriesTicker)?.polymarket}-g${i}` }),
    );
    let matched = 0;
    for (const [i, g] of games.entries()) {
      const r = matchWorldGame(g, candidates);
      if (r.matched) {
        matched++;
        // precision: never another game's slug
        expect(r.slug).toBe(candidates[i]?.slug);
      }
    }
    // Coverage on the synthetic set: only games that share teams and date with another fail (ambiguity).
    expect(matched / games.length).toBeGreaterThan(0.95);
  });

  it("two-way: links each World market to the right outcome token, in either team order", () => {
    const g = byTicker("WXNBA-26DEC07LACMIN");
    for (const swap of [false, true]) {
      const ev = synthetic(g, { swap });
      const r = matchWorldGame(g, [ev]);
      if (!r.matched) throw new Error(r.reason);
      const ml = ev.markets[0] as PmMarket;
      for (const o of r.outcomes) {
        expect(ml.tokenIds[ml.outcomes.indexOf(o.pmLabel)]).toBe(o.tokenId);
        expect(pmName("nba", o.worldTitle)).toBe(o.pmLabel);
      }
    }
  });

  it("three-way: draw linked to the draw market's YES token", () => {
    const g = byTicker("WXBUNDESLIGA-26DEC061630VSTUELVE");
    const ev = synthetic(g);
    const r = matchWorldGame(g, [ev]);
    if (!r.matched) throw new Error(r.reason);
    const draw = r.outcomes.find((o) => o.draw);
    expect(draw?.worldTicker).toBe("WXBUNDESLIGA-26DEC061630VSTUELVE-DRAW");
    expect(draw?.tokenId).toBe(ev.markets[2]?.tokenIds[0]);
    expect(r.outcomes.find((o) => o.worldTitle === "Elversberg")?.pmLabel).toBe("SV 07 Elversberg");
    expect(r.inPlayFromMs).toBe(Date.parse("2026-12-06T16:30:00Z"));
  });

  it("refuses a date mismatch (one day off)", () => {
    const g = byTicker("WXNBA-26DEC07LACMIN");
    const r = matchWorldGame(g, [synthetic(g, { startMs: Date.parse("2026-12-08T01:00:00Z") })]);
    expect(r.matched).toBe(false);
    expect(r.reason).toMatch(/World ticker date is 2026-12-07/);
  });

  it("refuses a game starting after World's close", () => {
    const g = byTicker("WXNBA-26DEC07LACMIN");
    const close = (g.markets[0]?.closeTimeSec as number) * 1000;
    const r = matchWorldGame(g, [
      synthetic(g, { startMs: Math.max(close, Date.parse("2026-12-07T23:59:00Z")) }),
    ]);
    expect(r.matched).toBe(false);
  });

  it("refuses a closed Polymarket event and a closed moneyline", () => {
    const g = byTicker("WXNBA-26DEC07LACMIN");
    expect(matchWorldGame(g, [synthetic(g, { closed: true })]).matched).toBe(false);
    const ev = synthetic(g);
    (ev.markets[0] as PmMarket).closed = true;
    expect(matchWorldGame(g, [ev]).reason).toMatch(/closed/);
  });

  it("refuses ambiguity: two open candidates for the same game", () => {
    const g = byTicker("WXNBA-26DEC07LACMIN");
    const r = matchWorldGame(g, [
      synthetic(g, { slug: "nba-lac-min-2026-12-07" }),
      synthetic(g, { slug: "nba-min-lac-2026-12-07" }),
    ]);
    expect(r.matched).toBe(false);
    expect(r.reason).toMatch(/ambiguous/);
  });

  it("refuses a different opponent, another league and spreads-only events", () => {
    const g = byTicker("WXNBA-26DEC07LACMIN");
    const other = synthetic(byTicker("WXNBA-26DEC08BKNCHI"), { startMs: Date.parse("2026-12-07T03:00:00Z") });
    expect(matchWorldGame(g, [other]).matched).toBe(false);
    const ev = synthetic(g);
    expect(matchWorldGame(g, [{ ...ev, slug: `nhl-${ev.slug}` }]).matched).toBe(false);
    expect(
      matchWorldGame(g, [{ ...ev, markets: ev.markets.filter((m) => m.sportsMarketType !== "moneyline") }])
        .matched,
    ).toBe(false);
  });

  it("refuses soccer without its draw market, and unmapped leagues", () => {
    const g = byTicker("WXBUNDESLIGA-26DEC061630VSTUELVE");
    const ev = synthetic(g);
    expect(matchWorldGame(g, [{ ...ev, markets: ev.markets.slice(0, 2) }]).matched).toBe(false);
    const ufc = recorded.find((e) => e.seriesTicker === "WXUFCFIGHT") as Recorded;
    expect(matchWorldGame(toGame(ufc), []).reason).toMatch(/not mapped/);
  });

  it("an unaliased team never auto-matches, however close its name (Texas vs Texas State Bobcats)", () => {
    const g: WorldGame = {
      seriesTicker: "WXNCAAMBB",
      eventTicker: "WXNCAAMBB-26DEC05TEXMICH",
      title: "Texas vs Michigan",
      status: "active",
      markets: [
        {
          ticker: "WXNCAAMBB-26DEC05TEXMICH-TEX",
          title: "Texas",
          closeTimeSec: Date.parse("2026-12-06T06:00:00Z") / 1000,
          status: "active",
        },
        {
          ticker: "WXNCAAMBB-26DEC05TEXMICH-MICH",
          title: "Michigan",
          closeTimeSec: Date.parse("2026-12-06T06:00:00Z") / 1000,
          status: "active",
        },
      ],
    };
    const ev: PmGameEvent = {
      slug: "cbb-txst-mst-2026-12-05",
      title: "Texas State Bobcats vs. Michigan State Spartans",
      closed: false,
      markets: [
        mk({
          slug: "cbb-txst-mst-2026-12-05",
          outcomes: ["Texas State Bobcats", "Michigan State Spartans"],
          tokenIds: ["1", "2"],
          gameStartMs: Date.parse("2026-12-06T00:00:00Z"),
        }),
      ],
    };
    // Both names score exactly the threshold on fuzzy alone; without alias entries nothing matches.
    expect(fuzzyTeamScore("Texas", "Texas State Bobcats")).toBe(0.85);
    expect(teamScore("cbb", "Texas", "Texas State Bobcats", {})).toBe(0.84);
    expect(teamScore("cbb", "Texas", "Texas", {})).toBe(0.84);
    const r = matchWorldGame(g, [ev], { aliases: {} });
    expect(r.matched).toBe(false);
    expect(r.reason).toBe("team not in alias table: Texas, Michigan");
    // Even with alias entries pointing at the right teams, Texas State is not Texas.
    const aliases = {
      cbb: {
        Texas: { name: "Texas Longhorns", abbreviation: "tex", alias: null },
        Michigan: { name: "Michigan Wolverines", abbreviation: "mich", alias: null },
      },
    };
    expect(matchWorldGame(g, [ev], { aliases }).matched).toBe(false);
  });

  it("doubleheader: a same-teams game outside the close window is refused, the right one matched", () => {
    const g = byTicker("WXNBA-26DEC07LACMIN");
    const close = (g.markets[0]?.closeTimeSec as number) * 1000;
    const late = synthetic(g, { slug: "nba-lac-min-2026-12-07-g2", startMs: close - 2 * 3_600_000 });
    expect(matchWorldGame(g, [late]).reason).toMatch(/2\.0 h before World's close, outside 3\.5–8\.5 h/);
    const early = synthetic(g, { slug: "nba-lac-min-2026-12-07-g0", startMs: close - 10 * 3_600_000 + 1 });
    const right = synthetic(g, { slug: "nba-lac-min-2026-12-07" });
    const r = matchWorldGame(g, [late, early, right]);
    expect(r.matched && r.slug).toBe("nba-lac-min-2026-12-07");
  });

  it("refuses weak team names below threshold", () => {
    const g = byTicker("WXNBA-26DEC07LACMIN");
    const ev = synthetic(g);
    (ev.markets[0] as PmMarket).outcomes = ["Clippers", "Wolves of Minneapolis"];
    expect(matchWorldGame(g, [ev]).matched).toBe(false);
  });
});

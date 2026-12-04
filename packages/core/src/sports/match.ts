// Match a World game to the same game on Polymarket (spec 016 T003). Pure: no I/O, no clock.
// Rules: same league, both teams (order-insensitive), Polymarket gameStartTime UTC date == World ticker
// date, game start before World's close, open moneyline only, one candidate above threshold. Anything
// else is "no reference": a missed match costs coverage, a wrong match would price the wrong game.

import { HAND_TEAM_ALIASES, type PmTeamRef, type TeamAliasTable } from "./aliases.js";
import { leagueForWorldSeries, type SportsLeague, worldTickerDate } from "./leagues.js";
import { fuzzyTeamScore, normName } from "./names.js";
import { GENERATED_TEAM_ALIASES } from "./teams.generated.js";

/** One World market of a game event (one per outcome; soccer adds "Draw"). */
export interface WorldGameMarket {
  ticker: string;
  title: string;
  closeTimeSec: number;
  status: string;
}

/** Structural subset of a World `world_get_events` game event. */
export interface WorldGame {
  seriesTicker: string;
  eventTicker: string;
  title: string;
  status: string;
  markets: WorldGameMarket[];
}

/** One Polymarket market as parsed by venue-polymarket (Gamma). */
export interface PmMarket {
  slug: string;
  question: string;
  /** "moneyline", "spreads", "totals", ...; null for non-game markets */
  sportsMarketType: string | null;
  /** Gamma gameStartTime as Unix ms (UTC); null when absent or unparseable */
  gameStartMs: number | null;
  outcomes: string[];
  /** CLOB token per outcome, same order as outcomes */
  tokenIds: string[];
  groupItemTitle: string | null;
  closed: boolean;
  acceptingOrders: boolean;
}

/** A team on a Polymarket event record, with its home/away ordering. */
export interface PmEventTeam {
  name: string;
  abbreviation: string | null;
  alias: string | null;
  ordering: "home" | "away" | null;
}

/** A Polymarket event (one game) with its markets. */
export interface PmGameEvent {
  slug: string;
  title: string;
  closed: boolean;
  markets: PmMarket[];
  /** Present on the full event record (/events/slug, public-search), not on /markets listings. */
  teams?: PmEventTeam[];
}

/** One World outcome market linked to the Polymarket outcome token that pays on the same result. */
export interface SportsOutcomeLink {
  worldTicker: string;
  worldTitle: string;
  draw: boolean;
  pmLabel: string;
  pmMarketSlug: string;
  tokenId: string;
}

export type SportsMatch =
  | {
      matched: true;
      slug: string;
      confidence: number;
      reason: string;
      /** Polymarket gameStartTime (Unix ms) */
      gameStartMs: number;
      /** Kickoff from the World ticker (soccer "…061400…" = 14:00 UTC), Unix ms; null when absent */
      worldKickoffMs: number | null;
      /** Earliest of the two: the game counts as in play from here */
      inPlayFromMs: number;
      outcomes: SportsOutcomeLink[];
    }
  | { matched: false; slug: null; confidence: number; reason: string };

export const MATCH_THRESHOLD = 0.85;
/** Without an alias-table entry a team never reaches the threshold, however close the name. */
export const UNALIASED_MAX_SCORE = 0.84;
/**
 * World closes a game market a fixed time after the start (match-labels 2026-12-04: 4–8 h, mostly 6 h US
 * leagues, 8 h soccer/NFL/NCAAFB). A Polymarket start outside this window before World's close is another
 * game (doubleheader, rescheduled game).
 */
export const CLOSE_AFTER_START_MS: readonly [number, number] = [3.5 * 3_600_000, 8.5 * 3_600_000];

export interface MatchOptions {
  threshold?: number;
  /** Override the committed alias tables (tests). */
  aliases?: TeamAliasTable;
}

const isDraw = (m: WorldGameMarket) => m.title.trim().toLowerCase() === "draw" || m.ticker.endsWith("-DRAW");

function aliasFor(league: string, worldTitle: string, table?: TeamAliasTable): PmTeamRef | undefined {
  if (table) return table[league]?.[worldTitle];
  return HAND_TEAM_ALIASES[league]?.[worldTitle] ?? GENERATED_TEAM_ALIASES[league]?.[worldTitle];
}

/**
 * Score that a World team title names a Polymarket outcome label. A known alias gives 1 on an exact name;
 * a known alias that names a different team caps the score below any threshold. Without an alias the
 * fuzzy score is capped at UNALIASED_MAX_SCORE: an unaliased team never auto-matches.
 */
export function teamScore(
  league: string,
  worldTitle: string,
  pmLabel: string,
  table?: TeamAliasTable,
): number {
  const ref = aliasFor(league, worldTitle, table);
  const label = normName(pmLabel);
  if (ref) {
    if (normName(ref.name) === label || (ref.alias !== null && normName(ref.alias) === label)) return 1;
    return Math.min(0.5, fuzzyTeamScore(worldTitle, pmLabel));
  }
  return Math.min(UNALIASED_MAX_SCORE, fuzzyTeamScore(worldTitle, pmLabel));
}

interface Side {
  label: string;
  tokenId: string;
  slug: string;
}

type Scored =
  | { ok: true; confidence: number; reason: string; gameStartMs: number; outcomes: SportsOutcomeLink[] }
  | { ok: false; confidence: number; reason: string };

const utcDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function scoreEvent(
  league: SportsLeague,
  teams: WorldGameMarket[],
  draw: WorldGameMarket | undefined,
  date: string,
  closeMs: number,
  ev: PmGameEvent,
  opts: MatchOptions,
): Scored {
  const threshold = opts.threshold ?? MATCH_THRESHOLD;
  const reject = (reason: string, confidence = 0): Scored => ({ ok: false, confidence, reason });
  if (ev.closed) return reject(`${ev.slug}: Polymarket event is closed`);
  const ml = ev.markets.filter((m) => m.sportsMarketType === "moneyline");
  if (ml.some((m) => m.closed || !m.acceptingOrders))
    return reject(`${ev.slug}: moneyline closed or not accepting orders`);

  let sides: Side[];
  let drawSide: Side | undefined;
  if (draw === undefined) {
    const m = ml[0];
    if (ml.length !== 1 || !m || m.outcomes.length !== 2 || m.tokenIds.length !== 2) {
      return reject(`${ev.slug}: expected one two-outcome moneyline market, found ${ml.length}`);
    }
    sides = m.outcomes.map((label, i) => ({ label, tokenId: m.tokenIds[i] as string, slug: m.slug }));
  } else {
    // Soccer: three Yes/No markets (home win, draw, away win); the YES token pays on that result.
    const yesSides: (Side & { isDraw: boolean })[] = [];
    for (const m of ml) {
      const yes = m.outcomes.findIndex((o) => o.toLowerCase() === "yes");
      const label = m.groupItemTitle ?? "";
      if (m.outcomes.length !== 2 || m.tokenIds.length !== 2 || yes < 0 || label === "") {
        return reject(`${ev.slug}: soccer moneyline market ${m.slug} is not a Yes/No market`);
      }
      const d = /^draw\b/i.test(label) || m.slug.endsWith("-draw");
      yesSides.push({ label, tokenId: m.tokenIds[yes] as string, slug: m.slug, isDraw: d });
    }
    const draws = yesSides.filter((s) => s.isDraw);
    sides = yesSides.filter((s) => !s.isDraw);
    if (ml.length !== 3 || draws.length !== 1 || sides.length !== 2) {
      return reject(`${ev.slug}: expected three result markets (two teams and a draw), found ${ml.length}`);
    }
    drawSide = draws[0];
  }

  const [w0, w1] = teams as [WorldGameMarket, WorldGameMarket];
  const [s0, s1] = sides as [Side, Side];
  const sc = (w: WorldGameMarket, s: Side) => teamScore(league.polymarket, w.title, s.label, opts.aliases);
  const straight = Math.min(sc(w0, s0), sc(w1, s1));
  const swapped = Math.min(sc(w0, s1), sc(w1, s0));
  const best = Math.max(straight, swapped);
  if (best < threshold) {
    return reject(
      `${ev.slug}: teams do not match (${w0.title} / ${w1.title} vs ${s0.label} / ${s1.label}, ${best.toFixed(2)})`,
      best,
    );
  }
  if (Math.min(straight, swapped) >= threshold)
    return reject(`${ev.slug}: team assignment is ambiguous`, best);

  // Teams first, so a right-teams-wrong-date candidate is reported as the closest one.
  const starts = new Set(ml.map((m) => m.gameStartMs));
  const start = ml[0]?.gameStartMs ?? null;
  if (starts.size !== 1 || start === null) return reject(`${ev.slug}: no single game start time`, best);
  if (utcDate(start) !== date) {
    return reject(
      `${ev.slug}: game starts ${new Date(start).toISOString()}, World ticker date is ${date}`,
      best,
    );
  }
  if (!(start < closeMs)) return reject(`${ev.slug}: game starts after World's close`, best);
  const lead = closeMs - start;
  if (lead < CLOSE_AFTER_START_MS[0] || lead > CLOSE_AFTER_START_MS[1]) {
    return reject(
      `${ev.slug}: game starts ${(lead / 3_600_000).toFixed(1)} h before World's close, outside ${CLOSE_AFTER_START_MS.map((x) => x / 3_600_000).join("–")} h`,
      best,
    );
  }
  const pairs: [WorldGameMarket, Side][] =
    straight >= swapped
      ? [
          [w0, s0],
          [w1, s1],
        ]
      : [
          [w0, s1],
          [w1, s0],
        ];
  if (draw !== undefined && drawSide !== undefined) pairs.push([draw, drawSide]);
  const outcomes = pairs.map(([w, s]) => ({
    worldTicker: w.ticker,
    worldTitle: w.title,
    draw: w === draw,
    pmLabel: s.label,
    pmMarketSlug: s.slug,
    tokenId: s.tokenId,
  }));
  return {
    ok: true,
    confidence: best,
    reason: `league ${league.polymarket}, teams ${best.toFixed(2)}, game start ${new Date(start).toISOString()} on ticker date ${date}`,
    gameStartMs: start,
    outcomes,
  };
}

/** The best Polymarket counterpart of a World game among `candidates`, or a reason there is none. */
export function matchWorldGame(
  game: WorldGame,
  candidates: readonly PmGameEvent[],
  opts: MatchOptions = {},
): SportsMatch {
  const none = (reason: string, confidence = 0): SportsMatch => ({
    matched: false,
    slug: null,
    confidence,
    reason,
  });
  const league = leagueForWorldSeries(game.seriesTicker);
  if (league === null) return none(`league ${game.seriesTicker} is not mapped to Polymarket`);
  if (!game.eventTicker.startsWith(`${game.seriesTicker}-`)) return none("event ticker is not in its series");
  const td = worldTickerDate(game.eventTicker);
  if (td === null) return none("no game date in the World ticker");
  const teams = game.markets.filter((m) => !isDraw(m));
  const draws = game.markets.filter(isDraw);
  if (teams.length !== 2 || draws.length > 1) return none("World event is not a two-team game");
  if (league.threeWay !== (draws.length === 1)) {
    return none(league.threeWay ? "soccer game without a Draw market" : "unexpected Draw market");
  }
  if (game.markets.some((m) => !Number.isFinite(m.closeTimeSec))) return none("World close time missing");
  const closeMs = Math.min(...game.markets.map((m) => m.closeTimeSec)) * 1000;
  const missing = teams.filter((m) => aliasFor(league.polymarket, m.title, opts.aliases) === undefined);
  if (missing.length > 0) return none(`team not in alias table: ${missing.map((m) => m.title).join(", ")}`);

  const scored: { ev: PmGameEvent; s: Scored }[] = candidates
    .filter((ev) => ev.slug.startsWith(`${league.polymarket}-`))
    .map((ev) => ({ ev, s: scoreEvent(league, teams, draws[0], td.date, closeMs, ev, opts) }));
  const ok = scored.filter((x) => x.s.ok);
  if (ok.length > 1) {
    return none(`ambiguous: ${ok.map((x) => x.ev.slug).join(", ")} all match`, 0);
  }
  const hit = ok[0];
  if (hit?.s.ok) {
    const kickoff = td.time === null ? null : Date.parse(`${td.date}T${td.time}:00Z`);
    const differs = kickoff !== null && kickoff !== hit.s.gameStartMs;
    return {
      matched: true,
      slug: hit.ev.slug,
      confidence: hit.s.confidence,
      reason: differs
        ? `${hit.s.reason}; World ticker kickoff ${td.time} UTC differs, the earlier time counts as in play`
        : hit.s.reason,
      gameStartMs: hit.s.gameStartMs,
      worldKickoffMs: kickoff,
      inPlayFromMs: kickoff === null ? hit.s.gameStartMs : Math.min(kickoff, hit.s.gameStartMs),
      outcomes: hit.s.outcomes,
    };
  }
  // Most informative rejection: the candidate whose teams came closest.
  const near = [...scored].sort((a, b) => b.s.confidence - a.s.confidence)[0];
  if (!near) return none(`no open Polymarket ${league.polymarket} game listed`);
  return none(`no confident match; closest ${near.s.reason}`, near.s.confidence);
}

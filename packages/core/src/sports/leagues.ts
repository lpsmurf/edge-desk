// World sports series → Polymarket league (spec 016 T003). Pure: no I/O.

export interface SportsLeague {
  /** World series ticker, e.g. "WXNBA" */
  world: string;
  /** Polymarket sport code: the event slug prefix and the /teams league, e.g. "nba" */
  polymarket: string;
  /** Polymarket league tag on its game events (read from live events 2026-12-04; /sports primaryTagId is not always it) */
  tagId: number;
  /** true for soccer: a three-way result (home, draw, away) */
  threeWay: boolean;
}

/** Leagues World lists with game markets (recorded 2026-12-03) that Polymarket also lists. */
export const SPORTS_LEAGUES: readonly SportsLeague[] = [
  { world: "WXNBA", polymarket: "nba", tagId: 745, threeWay: false },
  { world: "WXNHL", polymarket: "nhl", tagId: 899, threeWay: false },
  { world: "WXNFL", polymarket: "nfl", tagId: 450, threeWay: false },
  { world: "WXNCAAMBB", polymarket: "cbb", tagId: 102114, threeWay: false },
  { world: "WXNCAAFB", polymarket: "cfb", tagId: 100351, threeWay: false },
  { world: "WXEPL", polymarket: "epl", tagId: 306, threeWay: true },
  { world: "WXUCL", polymarket: "ucl", tagId: 100977, threeWay: true },
  { world: "WXBUNDESLIGA", polymarket: "bun", tagId: 1494, threeWay: true },
  { world: "WXSERIEA", polymarket: "sea", tagId: 101962, threeWay: true },
  { world: "WXLIG", polymarket: "lal", tagId: 780, threeWay: true },
  { world: "WXLIGUE1", polymarket: "fl1", tagId: 102070, threeWay: true },
  { world: "WXMLS", polymarket: "mls", tagId: 100100, threeWay: true },
  { world: "WXUEFANATIONS", polymarket: "unl", tagId: 100816, threeWay: true },
];

const BY_WORLD = new Map(SPORTS_LEAGUES.map((l) => [l.world, l]));

/** The series part of a World ticker ("WXNBA-26DEC04CLECHI-CBUL" → "WXNBA"). */
export function worldSeriesOf(ticker: string): string {
  return ticker.split("-")[0] ?? "";
}

export function leagueForWorldSeries(series: string): SportsLeague | null {
  return BY_WORLD.get(series) ?? null;
}

/** True when the ticker belongs to a World sports series priced against Polymarket. */
export function isWorldSportsTicker(ticker: string): boolean {
  return BY_WORLD.has(worldSeriesOf(ticker));
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

export interface WorldTickerDate {
  /** "YYYY-MM-DD" */
  date: string;
  /** "HH:MM" when the ticker carries a kickoff time (soccer), else null */
  time: string | null;
}

/**
 * Game date from a World event ticker: "WXNBA-26DEC04CLECHI" → 2026-12-04; soccer tickers also carry
 * HHMM ("WXEPL-26DEC061400FULHEVER" → 14:00). Null when the ticker has no such date.
 */
export function worldTickerDate(eventTicker: string): WorldTickerDate | null {
  const part = eventTicker.split("-")[1] ?? "";
  const m = /^(\d\d)([A-Z]{3})(\d\d)/.exec(part);
  if (!m) return null;
  const month = MONTHS.indexOf(m[2] as string);
  const day = Number(m[3]);
  if (month < 0 || day < 1 || day > 31) return null;
  const date = `20${m[1]}-${String(month + 1).padStart(2, "0")}-${m[3]}`;
  // Reject impossible dates such as FEB30.
  if (new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) return null;
  const rest = part.slice(7);
  const t = /^([01]\d|2[0-3])([0-5]\d)(?=[A-Z])/.exec(rest);
  return { date, time: t ? `${t[1]}:${t[2]}` : null };
}

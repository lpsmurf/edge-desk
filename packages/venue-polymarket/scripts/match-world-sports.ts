// SC-001: match the recorded World games against live Polymarket and measure precision and coverage.
// Writes packages/venue-world/fixtures/mcp/sports/match-labels.json (labels only: event ticker,
// Polymarket slug or null, confidence, reason; no prices, per Polymarket's terms).
// Run: pnpm --filter @edge-desk/venue-polymarket match-world-sports
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  leagueForWorldSeries,
  matchWorldGame,
  type PmGameEvent,
  type PmTeamRef,
  SPORTS_LEAGUES,
  type WorldGame,
} from "@edge-desk/core";
import { createPolymarketClient } from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const DIR = resolve(here, "../../venue-world/fixtures/mcp/sports");

interface RecordedEvent {
  eventTicker: string;
  seriesTicker: string;
  title: string;
  status: string;
  markets: { ticker: string; title: string; closeTime: number; status: string }[];
}
const world = JSON.parse(readFileSync(resolve(DIR, "world-games.json"), "utf8")) as {
  recorded_at: string;
  events: RecordedEvent[];
};
const client = createPolymarketClient({ minIntervalMs: 500, timeoutMs: 30_000 });
const runAt = new Date().toISOString();

const toGame = (e: RecordedEvent): WorldGame => ({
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

// One listing per league that still has open World games, plus Polymarket's own team list (for the
// independent check: a label like "Olympique Lyonnais" carries the alias "Lyon").
const listings = new Map<string, PmGameEvent[]>();
const pmTeams = new Map<string, PmTeamRef[]>();
for (const league of SPORTS_LEAGUES) {
  if (!world.events.some((e) => e.seriesTicker === league.world && e.status !== "finalized")) continue;
  listings.set(league.world, (await client.openMoneylineGames(league.tagId)).data);
  pmTeams.set(league.world, (await client.teamsByLeague(league.polymarket)).data);
}

// ---- independent check (does not use the matcher's code or alias tables) ----
const MONTHS = "JANFEBMARAPRMAYJUNJULAUGSEPOCTNOVDEC";
function tickerDay(eventTicker: string): string | null {
  const m = /-(\d\d)([A-Z]{3})(\d\d)/.exec(eventTicker);
  if (!m) return null;
  const mon = MONTHS.indexOf(m[2] as string) / 3 + 1;
  return mon >= 1 ? `20${m[1]}-${String(mon).padStart(2, "0")}-${m[3]}` : null;
}
const GENERIC = new Set([
  "fc",
  "sc",
  "ac",
  "as",
  "cf",
  "ud",
  "cd",
  "sv",
  "vfb",
  "st",
  "state",
  "university",
  "college",
  "real",
  "club",
  "city",
  "united",
  "the",
  "de",
  "of",
]);
const toks = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ø/g, "o")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !GENERIC.has(t));
function independentCheck(e: RecordedEvent, ev: PmGameEvent): string | null {
  const day = tickerDay(e.eventTicker);
  const ml = ev.markets.filter((m) => m.sportsMarketType === "moneyline");
  const start = ml[0]?.gameStartMs;
  if (day === null || start == null) return "no date to compare";
  if (new Date(start).toISOString().slice(0, 10) !== day)
    return `date ${new Date(start).toISOString()} vs ${day}`;
  const slugDay = /(\d{4}-\d\d-\d\d)$/.exec(ev.slug)?.[1];
  if (!slugDay || Math.abs(Date.parse(slugDay) - Date.parse(day)) > 86_400_000)
    return `slug date ${slugDay} vs ${day}`;
  const labels = ml.flatMap((m) => [...m.outcomes, m.groupItemTitle ?? ""]).filter((l) => l !== "");
  const key = (x: string) => toks(x).join(" ");
  const teamWords = (pmTeams.get(e.seriesTicker) ?? [])
    .filter((t) =>
      labels.some((l) => key(l) === key(t.name) || (t.alias !== null && key(l) === key(t.alias))),
    )
    .flatMap((t) => [t.name, t.alias ?? ""]);
  const pmWords = new Set(toks([ev.title, ...labels, ...teamWords, ...ml.map((m) => m.question)].join(" ")));
  for (const m of e.markets) {
    if (m.ticker.endsWith("-DRAW")) continue;
    const w = toks(m.title.replace(/^[A-Z]{2,3} /, ""));
    if (!w.some((t) => pmWords.has(t))) return `team "${m.title}" not found in "${ev.title}"`;
  }
  return null;
}

interface Label {
  eventTicker: string;
  polymarketSlug: string | null;
  confidence: number;
  reason: string;
}
const labels: Label[] = [];
const stats = new Map<string, { total: number; open: number; matched: number; verified: number }>();
const review: string[] = [];

for (const e of world.events) {
  const s = stats.get(e.seriesTicker) ?? { total: 0, open: 0, matched: 0, verified: 0 };
  stats.set(e.seriesTicker, s);
  s.total++;
  if (leagueForWorldSeries(e.seriesTicker) === null) {
    labels.push({
      eventTicker: e.eventTicker,
      polymarketSlug: null,
      confidence: 0,
      reason: `league ${e.seriesTicker} not mapped`,
    });
    continue;
  }
  if (e.status === "finalized") {
    labels.push({
      eventTicker: e.eventTicker,
      polymarketSlug: null,
      confidence: 0,
      reason: "World event finalized; only open Polymarket games are matched",
    });
    continue;
  }
  s.open++;
  const candidates = listings.get(e.seriesTicker) ?? [];
  const r = matchWorldGame(toGame(e), candidates);
  labels.push({
    eventTicker: e.eventTicker,
    polymarketSlug: r.slug,
    confidence: Number(r.confidence.toFixed(3)),
    reason: r.reason,
  });
  if (!r.matched) continue;
  s.matched++;
  const ev = candidates.find((c) => c.slug === r.slug) as PmGameEvent;
  const bad = independentCheck(e, ev);
  if (bad === null) s.verified++;
  else review.push(`${e.eventTicker} "${e.title}" -> ${r.slug} "${ev.title}": ${bad}`);
}

writeFileSync(
  resolve(DIR, "match-labels.json"),
  `${JSON.stringify(
    {
      world_recorded_at: world.recorded_at,
      matched_at: runAt,
      source:
        "World games fixture matched by core matchWorldGame against live Polymarket Gamma open moneyline markets. Labels only: no Polymarket prices are stored (Polymarket terms).",
      labels,
    },
    null,
    2,
  )}\n`,
);

const pct = (a: number, b: number) => (b === 0 ? "-" : `${((100 * a) / b).toFixed(1)}%`);
console.log(`matched at ${runAt}`);
console.log("series            total  open  matched  coverage  verified  precision");
let T = { total: 0, open: 0, matched: 0, verified: 0 };
for (const [series, s] of [...stats].sort((a, b) => b[1].total - a[1].total)) {
  T = {
    total: T.total + s.total,
    open: T.open + s.open,
    matched: T.matched + s.matched,
    verified: T.verified + s.verified,
  };
  console.log(
    `${series.padEnd(17)} ${String(s.total).padStart(5)} ${String(s.open).padStart(5)} ${String(s.matched).padStart(8)} ${pct(s.matched, s.open).padStart(9)} ${String(s.verified).padStart(9)} ${pct(s.verified, s.matched).padStart(10)}`,
  );
}
console.log(
  `${"ALL".padEnd(17)} ${String(T.total).padStart(5)} ${String(T.open).padStart(5)} ${String(T.matched).padStart(8)} ${pct(T.matched, T.open).padStart(9)} ${String(T.verified).padStart(9)} ${pct(T.verified, T.matched).padStart(10)}`,
);
if (review.length > 0)
  console.log(`\nfailed the independent check (${review.length}):\n  ${review.join("\n  ")}`);

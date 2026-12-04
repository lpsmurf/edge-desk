// Live Polymarket reference for one World game: list open games, match, read each outcome's book, then
// re-read the game record so an event that closed during the book reads is caught.
import {
  leagueForWorldSeries,
  matchWorldGame,
  normName,
  type PmEventTeam,
  type PolymarketQuote,
  type SportsMatch,
  type SportsReference,
  type WorldGame,
} from "@edge-desk/core";
import type { PolymarketClient } from "./client.js";

export type SportsReferenceResult =
  | { ok: true; reference: SportsReference; match: Extract<SportsMatch, { matched: true }> }
  | { ok: false; reason: string; match?: SportsMatch };

/** Home/away of the team a Polymarket outcome label names, from the event's teams; null when not listed. */
export function homeAwayFor(
  label: string,
  teams: readonly PmEventTeam[] | undefined,
): "home" | "away" | null {
  const key = normName(label);
  const hits = (teams ?? []).filter(
    (t) => normName(t.name) === key || (t.alias !== null && normName(t.alias) === key),
  );
  return hits.length === 1 ? (hits[0]?.ordering ?? null) : null;
}

/** Match `game` against Polymarket's open games for its league and read the linked books live. */
export async function fetchSportsReference(
  client: PolymarketClient,
  game: WorldGame,
): Promise<SportsReferenceResult> {
  const league = leagueForWorldSeries(game.seriesTicker);
  if (league === null)
    return { ok: false, reason: `league ${game.seriesTicker} is not mapped to Polymarket` };
  const listed = await client.openMoneylineGames(league.tagId);
  const match = matchWorldGame(game, listed.data);
  if (!match.matched) return { ok: false, reason: match.reason, match };
  const quotes: PolymarketQuote[] = [];
  for (const o of match.outcomes) {
    const b = await client.book(o.tokenId);
    quotes.push({
      worldTicker: o.worldTicker,
      label: o.pmLabel,
      draw: o.draw,
      bid: b.data.bid,
      ask: b.data.ask,
      bookTsMs: b.data.bookTsMs,
      fetchedAtMs: b.fetchedAtMs,
      source: `${b.source} ${match.slug}`,
    });
  }
  // After the books: the game record must still be open, every linked market still accepting orders.
  const rec = (await client.eventBySlug(match.slug)).data;
  if (rec === null || rec.closed) {
    return { ok: false, reason: `Polymarket event ${match.slug} closed or gone after the book reads`, match };
  }
  for (const o of match.outcomes) {
    const m = rec.markets.find((x) => x.tokenIds.includes(o.tokenId));
    if (!m || m.closed || !m.acceptingOrders || m.gameStartMs !== match.gameStartMs) {
      return {
        ok: false,
        reason: `Polymarket market for ${o.pmLabel} closed, stopped accepting orders or moved after the book reads`,
        match,
      };
    }
  }
  const homeAway: Record<string, "home" | "away" | null> = {};
  for (const o of match.outcomes) if (!o.draw) homeAway[o.worldTicker] = homeAwayFor(o.pmLabel, rec.teams);
  return {
    ok: true,
    match,
    reference: {
      slug: match.slug,
      // In play from the earlier of Polymarket's start and World's ticker kickoff.
      gameStartMs: match.inPlayFromMs,
      matchConfidence: match.confidence,
      matchReason: match.reason,
      quotes,
      homeAway,
    },
  };
}

// Live Polymarket reference for one World game: list open games, match, read each outcome's book.
import {
  leagueForWorldSeries,
  matchWorldGame,
  type PolymarketQuote,
  type SportsMatch,
  type SportsReference,
  type WorldGame,
} from "@edge-desk/core";
import type { PolymarketClient } from "./client.js";

export type SportsReferenceResult =
  | { ok: true; reference: SportsReference; match: Extract<SportsMatch, { matched: true }> }
  | { ok: false; reason: string; match?: SportsMatch };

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
    },
  };
}

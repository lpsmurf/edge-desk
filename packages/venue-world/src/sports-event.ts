import type { WorldGame, WorldSportsRules } from "@edge-desk/core";
import { z } from "zod";

/**
 * Parse an agent-supplied World game event (one entry of `world_get_events` / `world_search`) into the
 * structural WorldGame core matches on (spec 016). Untrusted: fails closed with a reason, never throws.
 */
export type WorldGameParseResult = { ok: true; game: WorldGame } | { ok: false; reason: string };

const str = z.string().max(200);
const TICKER = /^[A-Z0-9][A-Z0-9-]{0,80}$/;

const eventSchema = z
  .object({
    eventTicker: str.regex(TICKER).optional(),
    ticker: str.regex(TICKER).optional(),
    seriesTicker: str.regex(/^[A-Z0-9]{1,30}$/),
    title: str,
    status: str.min(1),
    markets: z
      .array(
        z
          .object({
            ticker: str.regex(TICKER),
            title: str.optional(),
            yesSubTitle: str.optional(),
            closeTime: z.union([z.number().int().positive(), z.string().regex(/^[0-9]{9,11}$/)]),
            status: str.min(1),
          })
          .passthrough(),
      )
      .min(2)
      .max(10),
  })
  .passthrough();

export function parseWorldGameEvent(input: unknown): WorldGameParseResult {
  const r = eventSchema.safeParse(input);
  if (!r.success)
    return { ok: false, reason: `event invalid: ${r.error.issues[0]?.path.join(".") || "root"}` };
  const e = r.data;
  const eventTicker = e.eventTicker ?? e.ticker;
  if (eventTicker === undefined) return { ok: false, reason: "event has no eventTicker" };
  if (!eventTicker.startsWith(`${e.seriesTicker}-`))
    return { ok: false, reason: "event ticker is not in its series" };
  const markets = e.markets.map((m) => ({
    ticker: m.ticker,
    // World's recorded game markets carry the outcome in title; documented shapes use yesSubTitle.
    title: (m.title ?? "").trim() || (m.yesSubTitle ?? "").trim(),
    closeTimeSec: Number(m.closeTime),
    status: m.status,
  }));
  if (markets.some((m) => !m.ticker.startsWith(`${eventTicker}-`))) {
    return { ok: false, reason: "a market ticker is not in this event" };
  }
  if (markets.some((m) => m.title === "")) return { ok: false, reason: "a market has no outcome title" };
  if (new Set(markets.map((m) => m.ticker)).size !== markets.length)
    return { ok: false, reason: "duplicate market tickers" };
  return {
    ok: true,
    game: { seriesTicker: e.seriesTicker, eventTicker, title: e.title, status: e.status, markets },
  };
}

const rulesPart = z
  .object({
    template: z.string().max(2000).optional(),
    tokens: z.record(z.string(), z.object({ value: z.unknown().optional() }).passthrough()).optional(),
  })
  .passthrough();
const sportsMarketSchema = z
  .object({
    rulesPrimary: rulesPart.nullish(),
    rulesSecondary: rulesPart.nullish(),
    metadata: z.record(z.string(), z.unknown()).nullish(),
  })
  .passthrough();

/**
 * Settlement rule parts of a World sports market from `world_get_markets` (the event/search objects carry no
 * rules): rule templates, the candidate token and metadata.home_or_away. Missing parts are null, never guessed.
 */
export function worldSportsRules(market: unknown): WorldSportsRules {
  const r = sportsMarketSchema.safeParse(market);
  if (!r.success) return { primary: null, secondary: null, candidate: null, homeOrAway: null };
  const m = r.data;
  const cand = m.rulesPrimary?.tokens?.candidate?.value;
  const ha = m.metadata?.home_or_away;
  return {
    primary: m.rulesPrimary?.template ?? null,
    secondary: m.rulesSecondary?.template ?? null,
    candidate: typeof cand === "string" && cand.length <= 200 ? cand : null,
    homeOrAway: ha === "home" || ha === "away" ? ha : null,
  };
}

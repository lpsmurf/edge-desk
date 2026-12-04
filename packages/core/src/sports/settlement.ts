// Settlement equivalence for World sports markets vs Polymarket moneylines (spec 016). Pure: no I/O.
// Only World rule texts verified verbatim (world_get_markets, 2026-12-04) are recognised; anything else
// withholds the stake. Polymarket's rules are not parsed: its basis per league is an assumption, stated.

import { leagueForWorldSeries } from "./leagues.js";

export type SettlementBasis = "full game incl. overtime" | "90 minutes plus stoppage time";

/** The sports-relevant parts of a World market from world_get_markets (venue-world worldSportsRules). */
export interface WorldSportsRules {
  primary: string | null;
  secondary: string | null;
  /** rulesPrimary.tokens.candidate.value */
  candidate: string | null;
  /** metadata.home_or_away */
  homeOrAway: "home" | "away" | null;
}

interface KnownRule {
  series: string;
  primary: string;
  secondary: string;
  basis: SettlementBasis;
}

/** Verified 2026-12-04 on WXNHL-26DEC04BUFCGY-BSAB and WXUCL-26DEC092000FPORLIVE-LIVE. */
export const KNOWN_WORLD_SPORTS_RULES: readonly KnownRule[] = [
  {
    series: "WXNHL",
    primary: "Resolves Yes if {candidate} wins the {event} NHL game originally scheduled for {date}.",
    secondary:
      "If the game is postponed but begins within 48 hours of its originally scheduled start time, the market will remain open and resolve based on the official final result. If the game is cancelled or not started within 48 hours of its originally scheduled start, all markets will resolve to a fair price.",
    basis: "full game incl. overtime",
  },
  {
    series: "WXUCL",
    primary:
      "Resolves Yes if the official result of the {event} professional UEFA Champions League soccer game, originally scheduled for {date}, is {candidate} after 90 minutes plus stoppage time (does not include extra time or penalties).",
    secondary:
      'The following market refers to the {event} professional UEFA Champions League soccer game originally scheduled for {date} after 90 minutes plus stoppage time (does not include extra time or penalties). If the game ends in a draw, the market called "Draw" resolves to Yes. If the game is postponed, this market remains open until the game has been completed.',
    basis: "90 minutes plus stoppage time",
  },
];

export const POLYMARKET_RULES_UNVERIFIED = "Polymarket rules not verified by code; check before acting";

/** What Polymarket's moneyline is assumed to settle on: soccer result markets on regulation, else the full game. */
export function polymarketAssumedBasis(series: string): SettlementBasis | null {
  const league = leagueForWorldSeries(series);
  if (league === null) return null;
  return league.threeWay ? "90 minutes plus stoppage time" : "full game incl. overtime";
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** The World settlement basis when the rule text is a verified one, else null. */
export function worldSettlementBasis(
  series: string,
  rules: WorldSportsRules | undefined,
): SettlementBasis | null {
  if (!rules || rules.primary === null || rules.secondary === null) return null;
  const k = KNOWN_WORLD_SPORTS_RULES.find(
    (r) =>
      r.series === series &&
      squash(r.primary) === squash(rules.primary as string) &&
      squash(r.secondary) === squash(rules.secondary as string),
  );
  return k?.basis ?? null;
}

export interface SettlementCheck {
  /** set: the reference must not be used (wrong team mapping or wrong candidate) */
  refuse: string | null;
  /** reasons to withhold any stake while still showing the numbers */
  withheld: string[];
  notes: string[];
}

/**
 * Settlement checks for one World market against its linked Polymarket outcome: verified World rule,
 * candidate == market title, home/away agreement, and World basis == Polymarket's assumed basis.
 */
export function sportsSettlementCheck(input: {
  series: string;
  marketTitle: string;
  draw: boolean;
  rules: WorldSportsRules | undefined;
  /** Polymarket's home/away for the linked team; undefined/null when Polymarket did not say */
  pmHomeAway: "home" | "away" | null | undefined;
}): SettlementCheck {
  const withheld: string[] = [];
  const notes: string[] = [];
  const { series, rules } = input;
  if (rules?.candidate != null && squash(rules.candidate) !== squash(input.marketTitle)) {
    return {
      refuse: `World rule candidate "${rules.candidate}" is not the market title "${input.marketTitle}"`,
      withheld,
      notes,
    };
  }
  const worldBasis = worldSettlementBasis(series, rules);
  const pmBasis = polymarketAssumedBasis(series);
  if (worldBasis === null) {
    withheld.push(
      series === "WXNFL"
        ? "World settlement rules not verified (NFL games can tie; World's NFL rule text is not a recognised one)"
        : "World settlement rules not verified",
    );
  } else {
    notes.push(`World settles on the ${worldBasis} (rule text verified)`);
    if (rules?.candidate == null) withheld.push("World rule candidate missing");
  }
  if (pmBasis !== null) notes.push(`Polymarket moneyline assumed to settle on the ${pmBasis}`);
  if (worldBasis !== null && pmBasis !== null && worldBasis !== pmBasis) {
    withheld.push(`World settles on the ${worldBasis}, Polymarket assumed ${pmBasis}`);
  }
  if (!input.draw) {
    const w = rules?.homeOrAway ?? null;
    const p = input.pmHomeAway ?? null;
    if (w !== null && p !== null && w !== p) {
      return {
        refuse: `home/away disagree: World lists ${input.marketTitle} as ${w}, Polymarket as ${p}`,
        withheld,
        notes,
      };
    }
    if (w === null) withheld.push("home/away not cross-checked: World market metadata has no home_or_away");
    else if (p === null)
      withheld.push("home/away not cross-checked: Polymarket did not list the team's home/away");
  }
  notes.push(POLYMARKET_RULES_UNVERIFIED);
  return { refuse: null, withheld, notes };
}

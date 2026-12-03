// Ported from lpsmurf/polysharp src/fairvalue/devig.ts (pre-hackathon code), adapted:
// - code unchanged except quote style/formatting (biome) and the module comment trimmed;
// - added clvPoints (price-point CLV), preferred for prediction markets.

/** Decimal odds -> raw implied probability (still contains vig). */
export function decimalToImplied(decimalOdds: number): number {
  if (decimalOdds <= 1) throw new Error(`Invalid decimal odds: ${decimalOdds}`);
  return 1 / decimalOdds;
}

/**
 * Proportional (a.k.a. "multiplicative") de-vig over a set of outcomes.
 * Returns fair probabilities summing to 1.
 */
export function devigProportional(decimalOddsList: number[]): number[] {
  const raw = decimalOddsList.map(decimalToImplied);
  const overround = raw.reduce((a, b) => a + b, 0);
  if (overround <= 0) throw new Error("Non-positive overround");
  return raw.map((p) => p / overround);
}

/**
 * Convenience for a 2-way market: given both sides' decimal odds, return the
 * fair probability of the FIRST outcome.
 */
export function devigTwoWay(decimalA: number, decimalB: number): number {
  const [pA] = devigProportional([decimalA, decimalB]);
  return pA as number;
}

/** Closing Line Value in percent. Both inputs are probabilities (not odds).
 *  Positive = the market closed at a higher probability than your entry. */
export function clvPct(entryProb: number, closingProb: number): number {
  if (closingProb <= 0) return 0;
  return (closingProb / entryProb - 1) * 100;
}

/** Closing Line Value in price points (close - entry). Preferred for prediction markets. */
export function clvPoints(entry: number, close: number): number {
  return close - entry;
}

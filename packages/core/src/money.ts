/** A probability or outcome-token price, always in [0, 1]. */
export type Probability = number;

/** Clamp a value into [0, 1]; throws on NaN so bad data never becomes a price. */
export function toProbability(x: number): Probability {
  if (Number.isNaN(x)) throw new RangeError("probability is NaN");
  return Math.min(1, Math.max(0, x));
}

/**
 * World prices are u64 in billionths of a cent (1e-11 USD).
 * Source: docs.world.xyz/concepts/market-types/up-down.md
 */
export function worldPriceToUsd(raw: bigint | number | string): number {
  return Number(BigInt(raw)) / 1e11;
}

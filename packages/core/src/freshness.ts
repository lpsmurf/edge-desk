import type { Input, Source } from "./types.js";

/** Max age per source before an input is too old to act on. */
export const FRESHNESS_LIMITS_MS: Record<Source, number> = {
  phoenix: 10_000,
  world: 5_000,
  bookmaker: 60_000,
  model: Number.POSITIVE_INFINITY,
};

/** A fetchedAt further in the future than this is stale (clock skew; venue-phoenix MARK_MAX_FUTURE_SKEW_MS). */
export const MAX_FUTURE_SKEW_MS = 2_000;

/**
 * True if the input is older than its source's limit, or stamped more than
 * {@link MAX_FUTURE_SKEW_MS} in the future (unparseable timestamps count as stale).
 */
export function isStale(
  input: Input,
  nowMs: number,
  limits: Record<Source, number> = FRESHNESS_LIMITS_MS,
): boolean {
  const fetched = Date.parse(input.fetchedAt);
  if (Number.isNaN(fetched)) return true;
  if (fetched - nowMs > MAX_FUTURE_SKEW_MS) return true;
  return nowMs - fetched > limits[input.source];
}

/** True if any live input is stale; `static` inputs (immutable once published) are skipped. */
export function anyStale(
  inputs: Input[],
  nowMs: number,
  limits: Record<Source, number> = FRESHNESS_LIMITS_MS,
): boolean {
  return inputs.some((i) => !i.static && isStale(i, nowMs, limits));
}

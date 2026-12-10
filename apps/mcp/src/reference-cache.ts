// Shared short cache for Phoenix reads on the hosted server (spec 029 FR-010): many users asking about
// the same asset within 2 s cost one upstream call. The cached reference keeps its own read time, so
// every freshness check downstream still sees the real age of the data (constitution II).
import type { ReferenceSource } from "./handlers.js";

export const REFERENCE_CACHE_MS = 2_000;

export function cachedReferenceSource(
  inner: ReferenceSource,
  ttlMs: number = REFERENCE_CACHE_MS,
  clock: () => number = Date.now,
): ReferenceSource {
  const cache = new Map<string, { atMs: number; value: ReturnType<ReferenceSource> }>();
  return (asset, nowMs, opts) => {
    const t = clock();
    for (const [k, e] of cache) if (t - e.atMs > ttlMs) cache.delete(k);
    const key = JSON.stringify([
      asset,
      opts?.openTimeMs ?? null,
      opts?.longVol ?? false,
      opts?.bridgeFromMs ?? null,
    ]);
    const hit = cache.get(key);
    if (hit) return hit.value;
    // Shared between callers, so it is not tied to one caller's cancellation: the inner read keeps its
    // own timeout. A failed read is not cached.
    const { signal: _ignored, ...shared } = opts ?? {};
    const value = inner(asset, nowMs, shared);
    cache.set(key, { atMs: t, value });
    value.catch(() => {
      if (cache.get(key)?.value === value) cache.delete(key);
    });
    return value;
  };
}

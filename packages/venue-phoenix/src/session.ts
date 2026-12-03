import { createPhoenixClient, type PhoenixClient } from "@ellipsis-labs/rise";

/**
 * Shared Phoenix reads, to stay under Phoenix's per-IP rate limit (HTTP 429). One ticket used to
 * cost about seven calls: build and margin each loaded the exchange snapshot, market stats and the
 * trader state. Now:
 * - one module-level client per (API, RPC) pair lives for {@link SHARED_TTL_MS}; its exchange
 *   metadata is loaded once and reused by every ticket in that window;
 * - collateral assets are cached for the same window;
 * - market stats (all markets) and the trader snapshot are fetched once per ticket and shared by
 *   the order build and the margin preview.
 */

export const SHARED_TTL_MS = 60_000;

/**
 * Promise cache with a TTL. A rejected load is evicted so the next call retries instead of
 * replaying the failure for a minute.
 */
export function ttlCache<K, V>(ttlMs: number, now: () => number = Date.now) {
  const entries = new Map<K, { at: number; value: Promise<V> }>();
  return (key: K, load: () => Promise<V>): Promise<V> => {
    const hit = entries.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.value;
    const value = load();
    const entry = { at: now(), value };
    entries.set(key, entry);
    value.catch(() => {
      if (entries.get(key) === entry) entries.delete(key);
    });
    return value;
  };
}

/** Memoise a lazy load; a rejection is still delivered to callers but never left unhandled. */
export function once<T>(load: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () => {
    if (!value) {
      value = load();
      value.catch(() => undefined);
    }
    return value;
  };
}

let shared: { key: string; client: PhoenixClient; at: number } | null = null;

/**
 * The shared, read-only client (no Flight config, no websocket). Replaced after the TTL; the old
 * one is disposed a little later so tickets still using it can finish.
 */
export function sharedPhoenixClient(
  apiUrl: string,
  rpcUrl: string,
  nowMs: number = Date.now(),
): PhoenixClient {
  const key = `${apiUrl}\n${rpcUrl}`;
  if (shared && shared.key === key && nowMs - shared.at < SHARED_TTL_MS) return shared.client;
  if (shared) retire(shared.client);
  const client = createPhoenixClient({ apiUrl, rpcUrl, ws: false });
  shared = { key, client, at: nowMs };
  return client;
}

/** Drop the shared client (e.g. its exchange metadata failed to load) so the next ticket starts fresh. */
export function invalidateSharedClient(client: PhoenixClient): void {
  if (shared?.client === client) {
    shared = null;
    retire(client);
  }
}

function retire(client: PhoenixClient): void {
  const t = setTimeout(() => client.dispose(), 30_000);
  t.unref?.();
}

type AssetsResponse = Awaited<ReturnType<ReturnType<PhoenixClient["api"]["collateral"]>["getAssets"]>>;
const assetsCache = ttlCache<string, AssetsResponse>(SHARED_TTL_MS);

/** Collateral assets, cached per API URL for {@link SHARED_TTL_MS}. */
export const cachedAssets = (client: PhoenixClient, apiUrl: string): Promise<AssetsResponse> =>
  assetsCache(apiUrl, () => client.api.collateral().getAssets());

export type MarketsStats = Awaited<
  ReturnType<ReturnType<PhoenixClient["api"]["markets"]>["getLatestMarketsStats"]>
>;
export type TraderSnapshot = Awaited<
  ReturnType<ReturnType<PhoenixClient["api"]["traders"]>["getTraderStateSnapshot"]>
>;

/** The per-ticket reads shared by the order build and the margin preview; each runs at most once. */
export interface TicketReads {
  stats: () => Promise<MarketsStats>;
  trader: () => Promise<TraderSnapshot>;
}

export function ticketReads(client: PhoenixClient, authority: string): TicketReads {
  return {
    stats: once(() => client.api.markets().getLatestMarketsStats()),
    trader: once(() => client.api.traders().getTraderStateSnapshot(authority, { traderPdaIndex: 0 })),
  };
}

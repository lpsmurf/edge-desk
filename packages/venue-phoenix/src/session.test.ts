import type { PhoenixClient } from "@ellipsis-labs/rise";
import { describe, expect, it, vi } from "vitest";
import { previewMarginWith } from "./margin.js";
import { cachedAssets, once, ticketReads, ttlCache } from "./session.js";

describe("ttlCache", () => {
  it("reuses a value inside the TTL and reloads after it", async () => {
    let t = 0;
    const cache = ttlCache<string, number>(60_000, () => t);
    const load = vi.fn(async () => t);
    expect(await cache("k", load)).toBe(0);
    t = 59_999;
    expect(await cache("k", load)).toBe(0);
    expect(load).toHaveBeenCalledTimes(1);
    t = 60_000;
    expect(await cache("k", load)).toBe(60_000);
    expect(load).toHaveBeenCalledTimes(2);
  });
  it("evicts a failed load so the next call retries", async () => {
    const cache = ttlCache<string, number>(60_000, () => 0);
    await expect(cache("k", async () => Promise.reject(new Error("429")))).rejects.toThrow("429");
    expect(await cache("k", async () => 7)).toBe(7);
  });
});

describe("once", () => {
  it("runs the load at most once and never leaves a rejection unhandled", async () => {
    const load = vi.fn(async () => {
      throw new Error("down");
    });
    const get = once(load);
    get(); // nobody awaits this one: must not become an unhandled rejection
    await expect(get()).rejects.toThrow("down");
    expect(load).toHaveBeenCalledTimes(1);
  });
});

/** A client whose API calls are counted; the data is too thin for a real margin result. */
function countingClient() {
  const calls = { exchange: 0, stats: 0, assets: 0, trader: 0 };
  const client = {
    exchange: {
      ready: async () => {
        calls.exchange++;
        return { markets: [] };
      },
    },
    api: {
      markets: () => ({
        getLatestMarketsStats: async () => {
          calls.stats++;
          return { markets: [] };
        },
      }),
      collateral: () => ({
        getAssets: async () => {
          calls.assets++;
          return [];
        },
      }),
      traders: () => ({
        getTraderStateSnapshot: async () => {
          calls.trader++;
          return { snapshot: { capabilities: { state: "active" }, subaccounts: [] } };
        },
      }),
    },
  } as unknown as PhoenixClient;
  return { client, calls };
}

describe("per-ticket reads", () => {
  it("share one stats and one trader call between build and margin", async () => {
    const { client, calls } = countingClient();
    const reads = ticketReads(client, "trader");
    // What the order build reads...
    await Promise.all([reads.stats(), reads.trader()]);
    // ...and the margin preview after it.
    const margin = await previewMarginWith(client, "https://api.test/a", reads, "SOL", "long", "0.01", {
      maxSlippageBps: 50,
    });
    expect(margin.available).toBe(false); // thin fake data; only the call counts matter here
    expect(calls).toMatchObject({ stats: 1, trader: 1, assets: 1 });
  });
  it("cache collateral assets across tickets for 60 s", async () => {
    const { client, calls } = countingClient();
    await cachedAssets(client, "https://api.test/b");
    await cachedAssets(client, "https://api.test/b");
    expect(calls.assets).toBe(1);
  });
});

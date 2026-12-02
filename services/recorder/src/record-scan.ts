// The record loop's view of one scan: the canonical runScan (run-scan.ts) plus the raw World markets,
// order books and Phoenix marks it read, captured by wrapping the venue clients it is given.
// Live mode only captures; fixture mode has no client reads, so `world.markets`/`quotes` and `refs` are empty.
import type { DataMode, Idea, Market, Quote } from "@edge-desk/core";
import { createPhoenixReader, type MarketSnapshot } from "@edge-desk/venue-phoenix";
import { createWorldClient, normaliseQuote } from "@edge-desk/venue-world";
import { runScan as runCanonicalScan, type ScanDeps, type ScanOptions } from "./run-scan.js";

export interface WorldData {
  markets: Market[];
  quotes: Quote[];
  /** ISO time the market lists were read */
  marketsFetchedAt: string;
  notes: string[];
}

export interface Reference {
  snapshot: MarketSnapshot;
}

export interface ScanResult {
  dataMode: DataMode;
  nowMs: number;
  world: WorldData;
  refs: Map<string, Reference>;
  /** Highest net edge first */
  ideas: Idea[];
}

/** One scan via the canonical runScan; throws its ScanError when every World series failed. */
export async function runScan(
  opts: Pick<ScanOptions, "fixtures" | "series" | "protocolFeePerContract">,
  base: Required<ScanDeps> = { world: createWorldClient(), phoenix: createPhoenixReader() },
): Promise<ScanResult> {
  const markets: Market[] = [];
  const quotes: Quote[] = [];
  const refs = new Map<string, Reference>();
  let marketsFetchedAt: string | undefined;
  const deps: Required<ScanDeps> = {
    world: {
      async listActiveMarkets(series, ro) {
        const list = await base.world.listActiveMarkets(series, ro);
        marketsFetchedAt = new Date().toISOString();
        markets.push(...list.markets.filter((m) => m.status === "active"));
        return list;
      },
      async getOrderbook(ticker, ro) {
        const ob = await base.world.getOrderbook(ticker, ro);
        const at = new Date().toISOString();
        quotes.push(...[ob.yesMint, ob.noMint].map((mint) => normaliseQuote(ob, mint, at)));
        return ob;
      },
    },
    phoenix: {
      async getMarketSnapshot(asset, ro) {
        const snapshot = await base.phoenix.getMarketSnapshot(asset, ro);
        refs.set(asset, { snapshot });
        return snapshot;
      },
      getRecentCandles: (asset, interval, limit, ro) =>
        base.phoenix.getRecentCandles(asset, interval, limit, ro),
    },
  };
  const envelope = await runCanonicalScan(opts, deps);
  // Copies: a read that missed the scan deadline may still land in the arrays afterwards.
  return {
    dataMode: envelope.dataMode,
    nowMs: Date.parse(envelope.generatedAt),
    world: {
      markets: [...markets],
      quotes: [...quotes],
      marketsFetchedAt: marketsFetchedAt ?? envelope.generatedAt,
      notes: envelope.notes,
    },
    refs: new Map(refs),
    ideas: envelope.ideas,
  };
}

import { describe, expect, it, vi } from "vitest";
import {
  authorityFromTx,
  discoverActiveTraders,
  getOpenPositions,
  getTraderFills,
  normaliseFill,
  withRetry,
} from "./traders.js";

const raw = (over: Record<string, unknown> = {}) => ({
  marketSymbol: "SOL",
  signature: "sig",
  fillId: "f1",
  timestamp: 1_000_000,
  eventIndex: 3,
  baseLotsAfter: "0.5",
  baseLotsDelta: "0.5",
  price: "70.5",
  realizedPnl: "0",
  fees: "0.01",
  liquidity: "taker" as const,
  tradeType: "market",
  ...over,
});

describe("normaliseFill", () => {
  it("maps a buy", () => {
    expect(normaliseFill(raw())).toMatchObject({
      ts: 1_000_000,
      symbol: "SOL",
      side: "buy",
      baseQty: 0.5,
      priceUsd: 70.5,
      feeUsd: 0.01,
      isLiquidation: false,
      tradeId: "f1",
    });
  });
  it("sells have positive baseQty and side sell", () => {
    const f = normaliseFill(raw({ baseLotsDelta: "-0.25", realizedPnl: "-1.5" }));
    expect(f.side).toBe("sell");
    expect(f.baseQty).toBe(0.25);
    expect(f.realizedPnlUsd).toBe(-1.5);
  });
  it("flags liquidation and adl, falls back to signature id", () => {
    expect(normaliseFill(raw({ tradeType: "liquidation", fillId: null })).tradeId).toBe("sig:3");
    expect(normaliseFill(raw({ tradeType: "adl" })).isLiquidation).toBe(true);
  });
  it("throws on non-numeric field", () => {
    expect(() => normaliseFill(raw({ price: "x" }))).toThrow(/fill.price/);
  });
});

describe("getTraderFills", () => {
  it("pages until older than fromMs and drops older fills", async () => {
    const pages = [
      {
        data: [raw({ fillId: "a", timestamp: 500 }), raw({ fillId: "b", timestamp: 400 })],
        nextCursor: "c1",
        hasMore: true,
      },
      {
        data: [raw({ fillId: "c", timestamp: 300 }), raw({ fillId: "d", timestamp: 100 })],
        nextCursor: "c2",
        hasMore: true,
      },
      { data: [raw({ fillId: "e", timestamp: 50 })], nextCursor: null, hasMore: false },
    ];
    const calls: (string | undefined)[] = [];
    const api = {
      getTraderTradesHistory: async (_a: string, r?: { cursor?: string | undefined }) => {
        calls.push(r?.cursor);
        return pages[calls.length - 1] as (typeof pages)[number];
      },
    };
    const fills = await getTraderFills("auth", 300, { api });
    expect(fills.map((f) => f.tradeId)).toEqual(["a", "b", "c"]);
    expect(calls).toEqual([undefined, "c1"]);
  });
  it("returns [] for a non-trader (404)", async () => {
    const api = {
      getTraderTradesHistory: async () => {
        throw Object.assign(new Error("not found"), { status: 404 });
      },
    };
    expect(await getTraderFills("a", 0, { api })).toEqual([]);
  });
  it("stops when hasMore is false", async () => {
    const api = {
      getTraderTradesHistory: vi.fn(async () => ({ data: [raw()], nextCursor: "x", hasMore: false })),
    };
    expect(await getTraderFills("a", 0, { api })).toHaveLength(1);
    expect(api.getTraderTradesHistory).toHaveBeenCalledTimes(1);
  });
});

describe("getOpenPositions", () => {
  it("uses units when present, converts lots otherwise, skips zero", async () => {
    const api = {
      getTraderStateSnapshot: async () => ({
        snapshot: {
          subaccounts: [
            {
              positions: [
                { symbol: "SOL", basePositionLots: "250", basePositionUnits: "2.5", entryPriceUsd: "70" },
                { symbol: "AAPL", basePositionLots: "-3", entryPriceUsd: "351.97" },
                { symbol: "ADA", basePositionLots: "0", entryPriceUsd: "0.1" },
              ],
            },
          ],
        },
      }),
      getMarkets: async () => [{ symbol: "AAPL", baseLotsDecimals: 3 }],
    };
    expect(await getOpenPositions("a", { api })).toEqual([
      { symbol: "SOL", side: "long", baseQty: 2.5, entryPriceUsd: 70 },
      { symbol: "AAPL", side: "short", baseQty: 0.003, entryPriceUsd: 351.97 },
    ]);
  });
});

describe("withRetry", () => {
  it("retries 429 with backoff then succeeds", async () => {
    const sleep = vi.fn(async () => {});
    let n = 0;
    const out = await withRetry(
      async () => {
        if (++n < 3) throw new Error("rpc: 429 too many requests");
        return "ok";
      },
      { sleep },
    );
    expect(out).toBe("ok");
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([500, 1000]);
  });
  it("does not retry other errors", async () => {
    await expect(withRetry(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
  });
});

const PROGRAM = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const tx = (signer: string, program = PROGRAM, err: unknown = null) => ({
  blockTime: 2000,
  meta: { err },
  transaction: {
    message: {
      accountKeys: [
        { pubkey: signer, signer: true },
        { pubkey: "other", signer: false },
      ],
      instructions: [{ programId: program }],
    },
  },
});

describe("authorityFromTx", () => {
  it("returns the first signer for program txs only", () => {
    expect(authorityFromTx(tx("A"), PROGRAM)).toBe("A");
    expect(authorityFromTx(tx("A", "other"), PROGRAM)).toBeNull();
    expect(authorityFromTx(tx("A", PROGRAM, { x: 1 }), PROGRAM)).toBeNull();
    expect(authorityFromTx(null, PROGRAM)).toBeNull();
  });
});

describe("discoverActiveTraders", () => {
  it("dedupes authorities, retries 429, respects concurrency <= 4", async () => {
    const marketApi = {
      getMarketFills: async (symbol: string) => ({
        data: [
          { transactionSignature: "s1", timestamp: 5000 },
          { transactionSignature: "s2", timestamp: 4000 },
          { transactionSignature: `${symbol}-3`, timestamp: 3000 },
          { transactionSignature: "s4", timestamp: 100 },
        ],
        nextCursor: null,
        hasMore: false,
      }),
    };
    const signerFor: Record<string, string> = { s1: "A", s2: "A", "SOL-3": "B" };
    let inflight = 0;
    let peak = 0;
    let first429 = true;
    const fetchFn = (async (_url: string, init: { body: string }) => {
      const sig = JSON.parse(init.body).params[0] as string;
      inflight++;
      peak = Math.max(peak, inflight);
      await new Promise((r) => setTimeout(r, 2));
      inflight--;
      if (sig === "s1" && first429) {
        first429 = false;
        return { status: 429, ok: false, json: async () => ({}) };
      }
      return { status: 200, ok: true, json: async () => ({ result: tx(signerFor[sig] ?? "Z") }) };
    }) as unknown as typeof fetch;
    const res = await discoverActiveTraders({
      rpcUrl: "http://x",
      sinceMs: 1000,
      symbols: ["SOL"],
      concurrency: 10,
      fetchFn,
      marketApi,
      sleep: async () => {},
    });
    expect(res.authorities.sort()).toEqual(["A", "B"]);
    expect(res.scannedSignatures).toBe(3); // s4 is older than sinceMs
    expect(res.rateLimitHits).toBe(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(res.fromMs).toBe(2_000_000);
  });
});

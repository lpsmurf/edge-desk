import { describe, expect, it, vi } from "vitest";
import {
  candidatesFromTx,
  discoverActiveTraders,
  getOpenPositions,
  getTraderFills,
  normaliseFill,
  parseRetryAfter,
  verifyCandidate,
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
    const { fills, complete } = await getTraderFills("auth", 300, { api });
    expect(complete).toBe(true);
    expect(fills.map((f) => f.tradeId)).toEqual(["a", "b", "c"]);
    expect(calls).toEqual([undefined, "c1"]);
  });
  const notFound = () =>
    Object.assign(new Error("HTTP 404"), { status: 404, body: { error: "User not found" } });
  it("treats a first-page user-not-found 404 as empty and complete", async () => {
    const api = { getTraderTradesHistory: async () => Promise.reject(notFound()) };
    expect(await getTraderFills("a", 0, { api })).toMatchObject({ fills: [], complete: true });
  });
  it("throws on any other 404 and on a later-page 404", async () => {
    const other = {
      getTraderTradesHistory: async () => Promise.reject(Object.assign(new Error("route"), { status: 404 })),
    };
    await expect(getTraderFills("a", 0, { api: other })).rejects.toThrow("route");
    let n = 0;
    const later = {
      getTraderTradesHistory: async () => {
        if (n++ === 0) return { data: [raw()], nextCursor: "c", hasMore: true };
        throw notFound();
      },
    };
    await expect(getTraderFills("a", 0, { api: later })).rejects.toThrow();
  });
  it("stops when hasMore is false", async () => {
    const api = {
      getTraderTradesHistory: vi.fn(async () => ({ data: [raw()], nextCursor: "x", hasMore: false })),
    };
    expect((await getTraderFills("a", 0, { api })).fills).toHaveLength(1);
    expect(api.getTraderTradesHistory).toHaveBeenCalledTimes(1);
  });
  it("reports incomplete when the page cap is hit, and dedupes by tradeId", async () => {
    let n = 0;
    const api = {
      getTraderTradesHistory: async () => ({
        data: [raw({ fillId: "dup", timestamp: 9000 }), raw({ fillId: `u${n}`, timestamp: 9000 - n })],
        nextCursor: `c${n++}`,
        hasMore: true,
      }),
    };
    const res = await getTraderFills("a", 0, { api, maxPages: 3 });
    expect(res.complete).toBe(false);
    expect(res.pages).toBe(3);
    expect(res.fills.map((f) => f.tradeId)).toEqual(["dup", "u0", "u1", "u2"]);
  });
  it("errors on a cursor cycle", async () => {
    const api = {
      getTraderTradesHistory: async () => ({ data: [raw()], nextCursor: "same", hasMore: true }),
    };
    await expect(getTraderFills("a", 0, { api })).rejects.toThrow(/cursor cycle/);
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

const sponsored = {
  blockTime: 2000,
  meta: { err: null, innerInstructions: [{ instructions: [{ programId: PROGRAM }] }] },
  transaction: {
    message: {
      accountKeys: [
        { pubkey: "RELAYER", signer: true },
        { pubkey: "TRADER", signer: true },
      ],
      instructions: [{ programId: "wrapper" }],
    },
  },
};

describe("candidatesFromTx", () => {
  it("lists signers for program txs only", () => {
    expect(candidatesFromTx(tx("A"), PROGRAM)).toEqual(["A"]);
    expect(candidatesFromTx(tx("A", "other"), PROGRAM)).toEqual([]);
    expect(candidatesFromTx(tx("A", PROGRAM, { x: 1 }), PROGRAM)).toEqual([]);
    expect(candidatesFromTx(null, PROGRAM)).toEqual([]);
  });
  it("puts the fee payer last when a sponsored tx has another signer, and sees inner instructions", () => {
    expect(candidatesFromTx(sponsored, PROGRAM)).toEqual(["TRADER", "RELAYER"]);
  });
});

describe("verifyCandidate", () => {
  const api = (bySigner: Record<string, ReturnType<typeof raw>[]>) => ({
    getTraderTradesHistory: async (a: string) => ({
      data: bySigner[a] ?? [],
      nextCursor: null,
      hasMore: false,
    }),
  });
  it("accepts only the account whose history contains the signature", async () => {
    const a = api({ TRADER: [raw({ signature: "S1" })], RELAYER: [raw({ signature: "other" })] });
    expect(await verifyCandidate("TRADER", "S1", 0, a)).toBe(true);
    expect(await verifyCandidate("RELAYER", "S1", 0, a)).toBe(false);
    expect(await verifyCandidate("NOBODY", "S1", 0, a)).toBe(false);
  });
  it("rejects a maker counterparty who is not in the tx history", async () => {
    const a = api({ TAKER: [raw({ signature: "S1" })], MAKER: [raw({ signature: "S0" })] });
    expect(await verifyCandidate("MAKER", "S1", 0, a)).toBe(false);
  });
});

describe("parseRetryAfter", () => {
  it("handles seconds, dates, caps at 10 s and ignores junk", () => {
    expect(parseRetryAfter("2")).toBe(2000);
    expect(parseRetryAfter("120")).toBe(10_000);
    expect(parseRetryAfter(new Date(1_005_000).toUTCString(), 1_000_000)).toBe(5000);
    expect(parseRetryAfter("nonsense")).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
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
      tradesApi: {
        getTraderTradesHistory: async (a: string) => ({
          data: ["s1", "s2", "SOL-3"].map((signature) => raw({ signature, timestamp: 5000 })),
          nextCursor: null,
          hasMore: false,
        }),
      },
      sleep: async () => {},
    });
    expect(res.authorities.sort()).toEqual(["A", "B"]);
    expect(res.scannedSignatures).toBe(3); // s4 is older than sinceMs
    expect(res.rateLimitHits).toBe(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(res.fromMs).toBe(2_000_000);
  });
});

describe("discoverActiveTraders attribution", () => {
  it("returns the trader, not the fee payer, for a sponsored tx", async () => {
    const res = await discoverActiveTraders({
      rpcUrl: "http://x",
      sinceMs: 1000,
      symbols: ["SOL"],
      fetchFn: (async () => ({
        status: 200,
        ok: true,
        json: async () => ({ result: sponsored }),
      })) as unknown as typeof fetch,
      marketApi: {
        getMarketFills: async () => ({
          data: [{ transactionSignature: "S1", timestamp: 5000 }],
          nextCursor: null,
          hasMore: false,
        }),
      },
      tradesApi: {
        getTraderTradesHistory: async (a: string) => ({
          data: a === "TRADER" ? [raw({ signature: "S1", timestamp: 5000 })] : [],
          nextCursor: null,
          hasMore: false,
        }),
      },
      sleep: async () => {},
    });
    expect(res.authorities).toEqual(["TRADER"]);
    expect(res.unverifiedCandidates).toBe(1);
  });
});

describe("getCandlesRange", () => {
  it("pages forward until a short page", async () => {
    const bar = (t: number) => ({ time: t, open: "1", high: "1", low: "1", close: "1" });
    const calls: number[] = [];
    const api = {
      getCandlesV2: async (_s: string, p: { from: number }) => {
        calls.push(p.from);
        return { bars: p.from === 0 ? [bar(0), bar(60_000)] : [bar(120_000)] };
      },
    };
    const { getCandlesRange } = await import("./traders.js");
    const out = await getCandlesRange("SOL", 0, 1e9, { api, pageSize: 2 });
    expect(out.map((c) => c.t)).toEqual([0, 60_000, 120_000]);
    expect(calls).toEqual([0, 120_000]);
  });
});

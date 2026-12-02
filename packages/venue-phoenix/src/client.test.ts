import { describe, expect, it, vi } from "vitest";
import {
  CandlePagingError,
  collectCandlePages,
  createPhoenixReader,
  MAX_CANDLE_PAGES,
  normaliseCandle,
  normaliseMarketStats,
  normaliseTrade,
  PhoenixParseError,
  PhoenixTimeoutError,
  toNumber,
  withDeadline,
} from "./client.js";

describe("withDeadline", () => {
  it("rejects a never-resolving promise with PhoenixTimeoutError", async () => {
    vi.useFakeTimers();
    try {
      const p = withDeadline(new Promise<never>(() => undefined), 5000, "stalled body");
      const check = expect(p).rejects.toBeInstanceOf(PhoenixTimeoutError);
      await vi.advanceTimersByTimeAsync(5000);
      await check;
      await expect(p).rejects.toThrow("phoenix: stalled body timed out after 5000 ms");
    } finally {
      vi.useRealTimers();
    }
  });
  it("passes through a value that arrives in time", async () => {
    await expect(withDeadline(Promise.resolve(7), 50, "x")).resolves.toBe(7);
  });
});

describe("toNumber", () => {
  it("accepts number, string and bigint", () => {
    expect(toNumber(1.5, "x")).toBe(1.5);
    expect(toNumber("72.28", "x")).toBe(72.28);
    expect(toNumber(5n, "x")).toBe(5);
  });
  it("rejects missing, empty and non-finite values", () => {
    expect(() => toNumber(undefined, "x")).toThrow(/x/);
    expect(() => toNumber("", "x")).toThrow();
    expect(() => toNumber("abc", "x")).toThrow();
    expect(() => toNumber(Number.NaN, "x")).toThrow();
  });
});

describe("normaliseMarketStats", () => {
  it("maps stats to a snapshot with source and ISO time", () => {
    const s = normaliseMarketStats(
      { mark_price: 72.28, oracle_price: "72.3", current_funding_rate: 0.001, timestamp_ms: 1796238413000n },
      "SOL",
    );
    expect(s).toEqual({
      symbol: "SOL",
      markPrice: 72.28,
      indexPrice: 72.3,
      fundingRate: 0.001,
      source: "phoenix",
      fetchedAt: new Date(1796238413000).toISOString(),
    });
  });
});

describe("normaliseCandle", () => {
  it("maps fields", () => {
    expect(normaliseCandle({ time: 1, open: "2", high: 3, low: 1n, close: 2.5, isFinal: true })).toEqual({
      t: 1,
      o: 2,
      h: 3,
      l: 1,
      c: 2.5,
      isFinal: true,
    });
  });
  it("treats a missing isFinal flag as not final", () => {
    expect(normaliseCandle({ time: 1, open: 1, high: 1, low: 1, close: 1 }).isFinal).toBe(false);
  });
});

describe("normaliseTrade", () => {
  it("parses string numerics", () => {
    const t = normaliseTrade({
      signature: null,
      marketSymbol: "SOL",
      timestamp: 10,
      price: "72.1",
      baseLotsDelta: "-5",
      realizedPnl: "1.25",
      fees: "0.01",
      liquidity: "taker",
      tradeType: "market",
    });
    expect(t.price).toBe(72.1);
    expect(t.baseLotsDelta).toBe(-5);
    expect(t.symbol).toBe("SOL");
  });
});

describe("bad prices", () => {
  const stats = { mark_price: 1, oracle_price: 1, current_funding_rate: 0, timestamp_ms: 1 };
  it("rejects a zero or negative mark with a typed parse error", () => {
    expect(() => normaliseMarketStats({ ...stats, mark_price: 0 }, "SOL")).toThrow(PhoenixParseError);
    expect(() => normaliseMarketStats({ ...stats, mark_price: "-1" }, "SOL")).toThrow(
      /mark_price must be > 0/,
    );
  });
  it("rejects a zero candle close", () => {
    expect(() => normaliseCandle({ time: 1, open: 1, high: 1, low: 1, close: 0, isFinal: true })).toThrow(
      PhoenixParseError,
    );
  });
});

describe("createPhoenixReader deadline", () => {
  it("aborts the request when the body never arrives", async () => {
    let aborted = 0;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      init?.signal?.addEventListener("abort", () => aborted++);
      return new Response(new ReadableStream({ start() {} }), { status: 200 });
    }) as unknown as typeof fetch;
    const reader = createPhoenixReader({ fetchImpl, timeoutMs: 50 });
    await expect(reader.getMarketSnapshot("SOL")).rejects.toBeInstanceOf(PhoenixTimeoutError);
    expect(aborted).toBe(1);
  });
  it("aborts when the caller's signal aborts", async () => {
    let aborted = 0;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      init?.signal?.addEventListener("abort", () => aborted++);
      return new Response(new ReadableStream({ start() {} }), { status: 200 });
    }) as unknown as typeof fetch;
    const reader = createPhoenixReader({ fetchImpl });
    const ctrl = new AbortController();
    const p = reader.getRecentCandles("SOL", "1m", 10, { signal: ctrl.signal });
    ctrl.abort(new Error("stop"));
    await expect(p).rejects.toThrow("stop");
    expect(aborted).toBe(1);
  });
});

describe("collectCandlePages", () => {
  const bar = (time: number, close: number, isFinal = true) => ({
    time,
    open: 1,
    high: 2,
    low: 0.5,
    close,
    isFinal,
  });

  it("follows cursors, sorts ascending and de-duplicates", async () => {
    const cursors: (string | undefined)[] = [];
    const pages: Record<
      string,
      { bars: ReturnType<typeof bar>[]; page: { hasMore: boolean; nextCursor?: string } }
    > = {
      first: { bars: [bar(3, 3), bar(2, 2)], page: { hasMore: true, nextCursor: "c1" } },
      c1: { bars: [bar(2, 2), bar(1, 1)], page: { hasMore: true, nextCursor: "c2" } },
      c2: { bars: [bar(4, 4, false)], page: { hasMore: false } },
    };
    const out = await collectCandlePages(async (cursor) => {
      cursors.push(cursor);
      return pages[cursor ?? "first"];
    });
    expect(cursors).toEqual([undefined, "c1", "c2"]);
    expect(out.map((c) => c.t)).toEqual([1, 2, 3, 4]);
    expect(out[3].isFinal).toBe(false);
  });

  it("prefers the final copy of a duplicated candle", async () => {
    const out = await collectCandlePages(async (cursor) =>
      cursor
        ? { bars: [bar(1, 9, true)], page: { hasMore: false } }
        : { bars: [bar(1, 5, false)], page: { hasMore: true, nextCursor: "n" } },
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ c: 9, isFinal: true });
  });

  it("throws on a repeated cursor instead of returning partial history", async () => {
    let calls = 0;
    const p = collectCandlePages(async () => {
      calls++;
      return { bars: [bar(1, 1)], page: { hasMore: true, nextCursor: "same" } };
    });
    await expect(p).rejects.toMatchObject({ name: "CandlePagingError", kind: "repeated-cursor" });
    expect(calls).toBe(2);
  });

  it("throws on a cursor cycle that is not immediately repeated", async () => {
    const next: Record<string, string> = { first: "a", a: "b", b: "a" };
    const p = collectCandlePages(async (c) => ({
      bars: [],
      page: { hasMore: true, nextCursor: next[c ?? "first"] },
    }));
    await expect(p).rejects.toMatchObject({ kind: "repeated-cursor" });
  });

  it("throws when hasMore is true but there is no cursor", async () => {
    const p = collectCandlePages(async () => ({ bars: [bar(1, 1)], page: { hasMore: true } }));
    await expect(p).rejects.toBeInstanceOf(CandlePagingError);
    await expect(p).rejects.toMatchObject({ kind: "missing-cursor" });
  });

  it("throws when the page cap is hit", async () => {
    let n = 0;
    const p = collectCandlePages(async () => ({
      bars: [],
      page: { hasMore: true, nextCursor: `c${n++}` },
    }));
    await expect(p).rejects.toMatchObject({ kind: "page-cap" });
    expect(n).toBe(MAX_CANDLE_PAGES);
  });
});

import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createWorldClient, WorldError } from "./client.js";
import {
  CASH_MINT,
  mapStatus,
  normaliseEvent,
  normaliseEventLenient,
  normaliseEventsLenient,
  normaliseQuote,
  parseSeriesTicker,
  priceToUsd,
  WorldParseError,
  yesWon,
} from "./normalise.js";
import type { WorldEvent, WorldEventsResponse, WorldOrderbookResponse } from "./types.js";

const fx = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")) as T;

const firstEvent = (name: string): WorldEvent => {
  const ev = fx<WorldEventsResponse>(name).events[0];
  if (!ev) throw new Error(`fixture ${name} has no events`);
  return ev;
};

describe("parseSeriesTicker", () => {
  it("parses Up/Down series with variable symbol length", () => {
    expect(parseSeriesTicker("WXBTC60M")).toEqual({ variant: "updown", asset: "BTC", windowMinutes: 60 });
    expect(parseSeriesTicker("WXHYPE15M")).toEqual({ variant: "updown", asset: "HYPE", windowMinutes: 15 });
  });
  it("treats other series as match", () => {
    expect(parseSeriesTicker("WXFIFAWCM26")).toEqual({ variant: "match" });
  });
});

describe("priceToUsd", () => {
  it("divides by 1e11", () => {
    expect(priceToUsd(6_762_362_460_458_000)).toBeCloseTo(67623.62460458, 6);
    expect(priceToUsd("6762362460458000")).toBeCloseTo(67623.62460458, 6);
  });
  it("maps null/undefined to null and rejects junk", () => {
    expect(priceToUsd(null)).toBeNull();
    expect(priceToUsd(undefined)).toBeNull();
    expect(() => priceToUsd("abc")).toThrow(/numeric/);
    expect(() => priceToUsd(0)).toThrow(WorldParseError);
    expect(() => priceToUsd("-5")).toThrow(/> 0/);
  });
});

describe("mapStatus", () => {
  it("maps World lifecycle to core status", () => {
    expect(mapStatus("active")).toBe("active");
    expect(mapStatus("inactive")).toBe("active");
    expect(mapStatus("determined")).toBe("closed");
    expect(mapStatus("finalized")).toBe("resolved");
  });
});

describe("normaliseEvent", () => {
  it("maps an Up/Down event with an open price", () => {
    const [m, ...rest] = normaliseEvent(firstEvent("events-updown-open-price"));
    expect(rest).toHaveLength(0);
    expect(m).toMatchObject({
      ticker: "WXBTC60M-26DEC021900-60",
      seriesTicker: "WXBTC60M",
      variant: "updown",
      asset: "BTC",
      windowMinutes: 60,
      status: "active",
      openTime: "2026-12-02T19:00:00.000Z",
      closeTime: "2026-12-02T20:00:00.000Z",
    });
    expect(m?.openPriceUsd).toBeCloseTo(67623.62460458, 6);
    expect(m?.outcomes.map((o) => o.name)).toEqual(["YES", "NO"]);
    expect(m?.outcomes[0]?.mint).toMatch(/^YesMint/);
    expect(m?.outcomes[1]?.mint).toMatch(/^NoMint/);
  });

  it("gives null openPriceUsd when not yet published", () => {
    const [m] = normaliseEvent(firstEvent("events-updown-no-open-price"));
    expect(m?.openPriceUsd).toBeNull();
  });

  it("maps a Match Result event to one market per outcome", () => {
    const ms = normaliseEvent(firstEvent("events-match-result"));
    expect(ms.map((m) => m.ticker)).toEqual([
      "WXFIFAWCM26-26JUL12ARGSUI-ARG",
      "WXFIFAWCM26-26JUL12ARGSUI-SUI",
      "WXFIFAWCM26-26JUL12ARGSUI-DRAW",
    ]);
    for (const m of ms) {
      expect(m.variant).toBe("match");
      expect(m.openPriceUsd).toBeNull();
      expect(m.asset).toBeUndefined();
      expect(m.windowMinutes).toBeUndefined();
    }
  });

  it("throws when the CASH account is missing", () => {
    const ev = structuredClone(firstEvent("events-updown-open-price"));
    delete ev.markets?.[0]?.accounts?.[CASH_MINT];
    expect(() => normaliseEvent(ev)).toThrow(/CASH/);
  });

  it("returns [] without nested markets", () => {
    const ev = structuredClone(firstEvent("events-updown-open-price"));
    ev.markets = null;
    expect(normaliseEvent(ev)).toEqual([]);
  });
});

describe("normaliseQuote", () => {
  const ob = fx<WorldOrderbookResponse>("orderbook-both-sides");
  const at = "2026-12-02T19:15:00.000Z";

  it("reads the YES and NO sides by mint", () => {
    expect(normaliseQuote(ob, ob.yesMint, at)).toEqual({
      mint: ob.yesMint,
      bid: 0.51,
      ask: 0.53,
      bidSize: 120.5,
      askSize: 80,
      source: "world",
      fetchedAt: at,
    });
    expect(normaliseQuote(ob, ob.noMint, at)).toMatchObject({ bid: 0.47, ask: 0.49 });
  });

  it("returns null (not 0) for a missing side", () => {
    const nb = fx<WorldOrderbookResponse>("orderbook-no-bids");
    expect(normaliseQuote(nb, nb.yesMint, at)).toMatchObject({
      bid: null,
      bidSize: null,
      ask: 0.62,
      askSize: 40,
    });
    expect(normaliseQuote(nb, nb.noMint, at)).toMatchObject({ ask: null, askSize: null, bid: 0.38 });
  });

  it("returns an empty quote when the side is null", () => {
    const empty = { ...ob, yes: null };
    expect(normaliseQuote(empty, ob.yesMint, at)).toMatchObject({ bid: null, ask: null });
  });

  it("rejects unknown mints and out-of-range prices", () => {
    expect(() => normaliseQuote(ob, "other", at)).toThrow(/neither/);
    const bad = { ...ob, yes: { ts: 1, slotId: 1, bid: 51, ask: 0.5 } };
    expect(() => normaliseQuote(bad, ob.yesMint, at)).toThrow(/outside/);
  });
});

describe("createWorldClient (fake fetch)", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  it("throws a config error on a live call without a key", async () => {
    const prev = process.env.WORLD_API_KEY;
    delete process.env.WORLD_API_KEY;
    try {
      await expect(
        createWorldClient({ fetchImpl: async () => json({}) }).getOrderbook("X"),
      ).rejects.toMatchObject({
        kind: "config",
      });
    } finally {
      if (prev !== undefined) process.env.WORLD_API_KEY = prev;
    }
  });

  it("sends the key, query and retries once on 503", async () => {
    const urls: string[] = [];
    const keys: (string | null)[] = [];
    let n = 0;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      urls.push(url);
      keys.push(new Headers(init?.headers).get("x-api-key"));
      return n++ === 0 ? json({}, 503) : json(fx("events-updown-open-price"));
    }) as unknown as typeof fetch;
    const c = createWorldClient({ apiKey: "test-key", fetchImpl, sleep: async () => {} });
    const events = await c.listActiveEvents("WXBTC60M");
    expect(events).toHaveLength(1);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("/api/v1/events?seriesTicker=WXBTC60M&status=active&withNestedMarkets=true");
    expect(keys).toEqual(["test-key", "test-key"]);
  });

  it("gives up after one retry with a typed http error", async () => {
    const c = createWorldClient({
      apiKey: "k",
      fetchImpl: (async () => json({}, 429)) as unknown as typeof fetch,
      sleep: async () => {},
    });
    const err = await c.getOrderbook("T").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorldError);
    expect(err).toMatchObject({ kind: "http", status: 429 });
  });

  it("does not retry a 404", async () => {
    let n = 0;
    const c = createWorldClient({
      apiKey: "k",
      fetchImpl: (async () => {
        n++;
        return json({ code: "x", msg: "nf" }, 404);
      }) as unknown as typeof fetch,
    });
    await expect(c.getOrderbook("T")).rejects.toMatchObject({ status: 404 });
    expect(n).toBe(1);
  });

  it("getQuote hits the by-mint endpoint and normalises", async () => {
    const ob = fx<WorldOrderbookResponse>("orderbook-both-sides");
    let url = "";
    const c = createWorldClient({
      apiKey: "k",
      fetchImpl: (async (u: string) => {
        url = u;
        return json(ob);
      }) as unknown as typeof fetch,
      now: () => new Date("2026-12-02T19:15:00Z"),
    });
    const q = await c.getQuote(ob.noMint);
    expect(url).toContain(`/api/v1/market/by-mint/${ob.noMint}/orderbook`);
    expect(q).toMatchObject({ bid: 0.47, fetchedAt: "2026-12-02T19:15:00.000Z" });
  });

  it("times out a body that never arrives after the headers", async () => {
    vi.useFakeTimers();
    try {
      const stalled = new Response(new ReadableStream({ start() {} }), { status: 200 });
      const c = createWorldClient({
        apiKey: "k",
        fetchImpl: (async () => stalled) as unknown as typeof fetch,
      });
      const p = c.getOrderbook("T").catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await p).toMatchObject({ kind: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("normaliseEventLenient", () => {
  it("keeps a market with a zero open price as no-open-price and reports it", () => {
    const ev = firstEvent("events-updown-open-price");
    const bad = {
      ...ev,
      markets: (ev.markets ?? []).map((m) => ({ ...m, metadata: { ...m.metadata, open_price: "0" } })),
    };
    expect(() => normaliseEvent(bad)).toThrow(WorldParseError);
    const { markets, issues } = normaliseEventLenient(bad);
    expect(markets).toHaveLength(1);
    expect(markets[0]?.openPriceUsd).toBeNull();
    expect(issues).toEqual([
      {
        ticker: markets[0]?.ticker,
        asset: "BTC",
        error: expect.stringContaining("open_price"),
        skipped: false,
      },
    ]);
  });
});

describe("normaliseEventsLenient garbage entries", () => {
  it("[valid, null, 42, {}] keeps the valid market and skips three", () => {
    const ev = firstEvent("events-updown-open-price");
    const valid = ev.markets?.[0];
    const garbage = { ...ev, markets: [valid, null, 42, {}] as unknown as WorldEvent["markets"] };
    const list = normaliseEventsLenient([garbage]);
    expect(list.markets.map((m) => m.ticker)).toEqual([valid?.ticker]);
    expect(list.skipped).toBe(3);
    expect(list.issues.map((i) => i.ticker)).toEqual([`${ev.ticker}#1`, `${ev.ticker}#2`, `${ev.ticker}#3`]);
    expect(list.skipReason).toContain("not an object with a string ticker");
  });
});

describe("createWorldClient backoff", () => {
  it("abort during the retry backoff rejects and leaves no pending timers", async () => {
    vi.useFakeTimers();
    try {
      const c = createWorldClient({
        apiKey: "k",
        fetchImpl: (async () => new Response("busy", { status: 503 })) as unknown as typeof fetch,
      });
      const ctrl = new AbortController();
      const p = c.getOrderbook("T", { signal: ctrl.signal }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(10); // first attempt done, now sleeping 300 ms
      expect(vi.getTimerCount()).toBe(1);
      ctrl.abort(new Error("deadline"));
      expect(await p).toMatchObject({ kind: "aborted" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("listActiveMarkets reports what it drops", () => {
  it("returns skipped count and first reason instead of dropping silently", async () => {
    const ev = fx<WorldEventsResponse>("events-updown-open-price");
    const m = ev.events[0]?.markets?.[0];
    if (!ev.events[0] || !m) throw new Error("no market");
    const body = {
      events: [{ ...ev.events[0], markets: [m, { ...m, ticker: "BROKEN", accounts: {} }] }],
      cursor: null,
    };
    const c = createWorldClient({
      apiKey: "k",
      fetchImpl: (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch,
    });
    const list = await c.listActiveMarkets("WXBTC60M");
    expect(list.markets.map((x) => x.ticker)).toEqual([m.ticker]);
    expect(list.skipped).toBe(1);
    expect(list.skipReason).toContain("BROKEN");
    expect(list.issues).toEqual([expect.objectContaining({ ticker: "BROKEN", skipped: true })]);
  });
});

describe("createWorldClient abort", () => {
  it("cancels the in-flight request when the caller's signal aborts and stops paging", async () => {
    let calls = 0;
    let aborted = 0;
    const fetchImpl = (async (_u: string, init?: RequestInit) => {
      calls++;
      init?.signal?.addEventListener("abort", () => aborted++);
      return new Response(new ReadableStream({ start() {} }), { status: 200 });
    }) as unknown as typeof fetch;
    const c = createWorldClient({ apiKey: "k", fetchImpl });
    const ctrl = new AbortController();
    const p = c.listActiveEvents("WXBTC60M", { signal: ctrl.signal }).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 10));
    ctrl.abort(new Error("deadline"));
    expect(await p).toMatchObject({ kind: "aborted" });
    expect(calls).toBe(1);
    expect(aborted).toBe(1);
    await expect(c.getOrderbook("T", { signal: ctrl.signal })).rejects.toMatchObject({ kind: "aborted" });
    expect(calls).toBe(1);
  });
});

describe("yesWon", () => {
  const base = { ticker: "T", eventTicker: "E", openTime: 0, closeTime: 1, status: "finalized" };
  const prices = { open_price: 100e11, close_price: 99e11 }; // would say NO

  it("uses yes_redemption_value: 10000 -> YES, 0 -> NO, between -> scalar", () => {
    expect(yesWon({ ...base, yes_redemption_value: 10_000 })).toBe(true);
    expect(yesWon({ ...base, yes_redemption_value: 0 })).toBe(false);
    expect(yesWon({ ...base, yes_redemption_value: 5000 })).toBe("scalar");
    expect(yesWon({ ...base, yes_redemption_value: "10000" })).toBe(true);
    expect(yesWon({ ...base, yesRedemptionValue: 0 })).toBe(false);
  });

  it("never lets prices or result override the redemption value", () => {
    expect(yesWon({ ...base, yes_redemption_value: 10_000, result: "no", metadata: prices })).toBe(true);
    expect(yesWon({ ...base, yes_redemption_value: 0, result: "yes" })).toBe(false);
    expect(
      yesWon({ ...base, yes_redemption_value: 5000, metadata: { ...prices, close_price: 200e11 } }),
    ).toBe("scalar");
  });

  it("reads redemption-only payloads (no result, no prices) and metadata placement", () => {
    expect(yesWon({ ...base, metadata: { yes_redemption_value: 10_000 } })).toBe(true);
    expect(yesWon({ ...base, yes_redemption_value: 0, metadata: null })).toBe(false);
  });

  it("rejects out-of-range redemption values", () => {
    expect(() => yesWon({ ...base, yes_redemption_value: 10_001 })).toThrow();
    expect(() => yesWon({ ...base, yes_redemption_value: -1 })).toThrow();
  });

  it("falls back to result, then close vs open price, only when no redemption value exists", () => {
    expect(yesWon({ ...base, result: "NO" })).toBe(false);
    expect(yesWon({ ...base, result: "yes" })).toBe(true);
    expect(yesWon({ ...base, metadata: prices })).toBe(false);
    expect(yesWon({ ...base, metadata: { open_price: 100e11, close_price: 100e11 } })).toBe(true);
    expect(yesWon({ ...base })).toBeNull();
    expect(yesWon({ ...base, status: "active", yes_redemption_value: 10_000 })).toBeNull();
  });
});

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { WorldGame } from "@edge-desk/core";
import { describe, expect, it } from "vitest";
import { createPolymarketClient, PolymarketError, USER_AGENT } from "./client.js";
import { fetchSportsReference } from "./reference.js";

// Hand-made synthetic fixtures (see fixtures/synthetic/README.md): not Polymarket data. No network.
const fx = (name: string) =>
  JSON.parse(
    readFileSync(fileURLToPath(new URL(`../fixtures/synthetic/${name}.json`, import.meta.url)), "utf8"),
  );

type Handler = (url: string) => { status?: number; body: unknown } | Promise<never>;
function fakeFetch(handler: Handler, seen: { url: string; ua: string | null }[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, ua: new Headers(init?.headers).get("User-Agent") });
    const r = await handler(url);
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as typeof fetch;
}
const opts = (f: typeof fetch) => ({ fetch: f, minIntervalMs: 0 });

describe("createPolymarketClient", () => {
  it("sends the generic User-Agent and groups open moneyline markets", async () => {
    const seen: { url: string; ua: string | null }[] = [];
    const c = createPolymarketClient(opts(fakeFetch(() => ({ body: fx("markets-nba").markets }), seen)));
    const r = await c.openMoneylineGames(745);
    expect(r.data.map((e) => e.slug)).toEqual(["nba-cle-chi-2026-12-03"]);
    expect(r.source).toMatch(/Polymarket Gamma/);
    expect(seen[0]?.ua).toBe(USER_AGENT);
    expect(seen[0]?.url).toContain("sports_market_types=moneyline&closed=false&tag_id=745");
  });

  it("pages until a short page", async () => {
    const page = Array.from({ length: 100 }, () => fx("markets-nba").markets[0]);
    let n = 0;
    const c = createPolymarketClient(opts(fakeFetch(() => ({ body: n++ === 0 ? page : [] }))));
    await c.openMoneylineGames(745);
    expect(n).toBe(2);
  });

  it("reads one book with its fetch time", async () => {
    const c = createPolymarketClient({ ...opts(fakeFetch(() => ({ body: fx("book") }))), clock: () => 42 });
    const r = await c.book("1001");
    expect(r).toMatchObject({ fetchedAtMs: 42, data: { bid: 0.6, ask: 0.62 } });
  });

  it("maps failures to PolymarketError kinds", async () => {
    const http = createPolymarketClient(opts(fakeFetch(() => ({ status: 503, body: {} }))));
    await expect(http.book("1")).rejects.toMatchObject({ kind: "http" });
    const bad = createPolymarketClient(
      opts(fakeFetch(() => ({ body: { asset_id: "2", bids: [], asks: [] } }))),
    );
    await expect(bad.book("1")).rejects.toMatchObject({ kind: "invalid" });
    const big = createPolymarketClient({ ...opts(fakeFetch(() => ({ body: fx("book") }))), maxBytes: 10 });
    await expect(big.book("1001")).rejects.toMatchObject({ kind: "too-large" });
    const timeout = createPolymarketClient(
      opts(
        fakeFetch(() => {
          const e = new Error("t");
          e.name = "TimeoutError";
          return Promise.reject(e);
        }),
      ),
    );
    await expect(timeout.book("1")).rejects.toBeInstanceOf(PolymarketError);
    await expect(timeout.book("x")).rejects.toMatchObject({ kind: "invalid" });
  });

  it("returns null for an unknown event slug and validates slugs", async () => {
    const c = createPolymarketClient(opts(fakeFetch(() => ({ status: 404, body: {} }))));
    expect((await c.eventBySlug("nba-x-y-2026-01-01")).data).toBeNull();
    await expect(c.eventBySlug("../etc")).rejects.toMatchObject({ kind: "invalid" });
  });
});

describe("fetchSportsReference", () => {
  const game: WorldGame = {
    seriesTicker: "WXNBA",
    eventTicker: "WXNBA-26DEC04CLECHI",
    title: "CLE Cavaliers vs CHI Bulls",
    status: "active",
    markets: [
      { ticker: "WXNBA-26DEC04CLECHI-CBUL", title: "CHI Bulls", closeTimeSec: 1796360400, status: "active" },
      {
        ticker: "WXNBA-26DEC04CLECHI-CCAV",
        title: "CLE Cavaliers",
        closeTimeSec: 1796360400,
        status: "active",
      },
    ],
  };
  // Gamma /events/slug shape, synthetic: the moneyline market plus the teams with home/away ordering.
  const record = (over: Record<string, unknown> = {}, market: Record<string, unknown> = {}) => ({
    slug: "nba-cle-chi-2026-12-03",
    title: "Cavaliers vs. Bulls",
    closed: false,
    markets: [{ ...fx("markets-nba").markets[0], events: undefined, ...market }],
    teams: [
      { name: "Cavaliers", abbreviation: "cle", alias: "Cavaliers", ordering: "away" },
      { name: "Bulls", abbreviation: "chi", alias: "Bulls", ordering: "home" },
    ],
    ...over,
  });
  const route =
    (rec: unknown, seen: string[] = []) =>
    (url: string) => {
      seen.push(url);
      if (url.includes("/markets?")) return { body: fx("markets-nba").markets };
      if (url.includes("/events/slug/")) return { body: rec };
      const token = /token_id=(\d+)/.exec(url)?.[1] as string;
      return { body: { ...fx("book"), asset_id: token } };
    };

  it("re-reads the game after the books: home/away from its teams", async () => {
    const seen: string[] = [];
    const r = await fetchSportsReference(
      createPolymarketClient(opts(fakeFetch(route(record(), seen)))),
      game,
    );
    if (!r.ok) throw new Error(r.reason);
    expect(r.reference.homeAway).toEqual({
      "WXNBA-26DEC04CLECHI-CBUL": "home",
      "WXNBA-26DEC04CLECHI-CCAV": "away",
    });
    expect(seen.findIndex((u) => u.includes("/events/slug/"))).toBeGreaterThan(
      seen.findLastIndex((u) => u.includes("/book")),
    );
  });

  it("an event that closed or stopped accepting orders during the book reads is refused", async () => {
    for (const rec of [
      record({ closed: true }),
      record({}, { acceptingOrders: false }),
      record({}, { closed: true }),
      null,
    ]) {
      const f = fakeFetch((url) =>
        url.includes("/events/slug/") && rec === null ? { status: 404, body: {} } : route(rec)(url),
      );
      const r = await fetchSportsReference(createPolymarketClient(opts(f)), game);
      expect(r.ok).toBe(false);
      expect(r.ok === false && r.reason).toMatch(/after the book reads/);
    }
  });

  it("matches the game and reads one book per outcome", async () => {
    const f = fakeFetch(route(record()));
    const r = await fetchSportsReference(createPolymarketClient(opts(f)), game);
    if (!r.ok) throw new Error(r.reason);
    expect(r.reference.slug).toBe("nba-cle-chi-2026-12-03");
    expect(r.reference.quotes.map((q) => [q.worldTicker, q.label])).toEqual([
      ["WXNBA-26DEC04CLECHI-CBUL", "Bulls"],
      ["WXNBA-26DEC04CLECHI-CCAV", "Cavaliers"],
    ]);
  });
  it("no match: no book is read", async () => {
    let books = 0;
    const f = fakeFetch((url) => {
      if (url.includes("/book")) books++;
      return { body: [] };
    });
    const r = await fetchSportsReference(createPolymarketClient(opts(f)), game);
    expect(r.ok).toBe(false);
    expect(books).toBe(0);
  });
});

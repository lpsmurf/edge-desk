import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { PhoenixReference } from "@edge-desk/core";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { createHandlers, type ReferenceSource } from "./handlers.js";
import { createServer } from "./server.js";

const fx = (name: string): Record<string, unknown> =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../../../packages/venue-world/fixtures/mcp/${name}.json`, import.meta.url)),
      "utf8",
    ),
  );

const NOW_MS = 1796313710 * 1000;
const input = (inventory = 0) => ({
  market: fx("WXBTC60M-26DEC031600-60.market"),
  orderbook: fx("WXBTC60M-26DEC031600-60.orderbook"),
  read_at: new Date(1796313709 * 1000).toISOString(),
  inventory,
});
const ref: PhoenixReference = {
  spotUsd: 54700,
  sigmaAnnual: 0.6,
  readAtMs: NOW_MS - 1000,
  source: "fake Phoenix",
};
const make = (src: ReferenceSource = async () => ref, now = NOW_MS) =>
  createHandlers(
    async () => {
      throw new Error("no scan");
    },
    undefined,
    undefined,
    undefined,
    src,
    () => now,
  );

describe("suggestWorldQuotes handler", () => {
  it("quotes around the evaluate fair, next to World's quotes, with sources and times", async () => {
    const h = make();
    const r = await h.suggestWorldQuotes(input());
    if (!r.ok) throw new Error(r.reason);
    const ev = await h.evaluateWorldMarket({ ...input(), stakeUsd: 10 });
    if (!ev.ok) throw new Error(ev.reason);
    // no open reference in the fake Phoenix read: fair equals evaluate_world_market's
    expect(r.fair.basisUsd).toBeNull();
    expect(r.fair.yes).toBeCloseTo(ev.evaluation.fair?.yes as number, 12);
    expect(r.world.yesBid).toBeCloseTo(0.4231729, 7);
    expect(r.comparison).toMatch(/^World 42\/71, Edge Desk \d+\/\d+ /);
    const bid = r.quotes.yesBid as number;
    const ask = r.quotes.yesAsk as number;
    expect(bid).toBeLessThan(r.fair.yes);
    expect(ask).toBeGreaterThan(r.fair.yes);
    expect(ask - bid).toBeLessThan((r.world.yesAsk as number) - (r.world.yesBid as number));
    expect(r.world.bookAt).toBe(new Date(1796313708 * 1000).toISOString());
    expect(r.fair.source).toBe("fake Phoenix");
    expect(r.notes.join(" ")).toMatch(/Advisory only/);
  });

  it("applies the open-minute basis when Phoenix has the open candle", async () => {
    const plain = await make().suggestWorldQuotes(input());
    const adj = await make(async () => ({ ...ref, openRefUsd: 54600 })).suggestWorldQuotes(input());
    if (!plain.ok || !adj.ok) throw new Error("expected quotes");
    expect(adj.fair.basisUsd).not.toBeNull();
    expect(adj.fair.yes).not.toBeCloseTo(plain.fair.yes, 6);
  });

  it("skews against inventory and refuses bad inventory", async () => {
    const h = make();
    const flat = await h.suggestWorldQuotes(input(0));
    const long = await h.suggestWorldQuotes(input(40));
    if (!flat.ok || !long.ok) throw new Error("expected quotes");
    expect(long.quotes.yesBid as number).toBeLessThan(flat.quotes.yesBid as number);
    expect((await h.suggestWorldQuotes(input(Number.NaN))).ok).toBe(false);
  });

  it("gives no quotes inside the settlement window", async () => {
    const r = await make(
      async () => ({ ...ref, readAtMs: 1796317170 * 1000 }),
      1796317170 * 1000,
    ).suggestWorldQuotes(input());
    expect(r.ok).toBe(false);
  });

  it("refuses when the open price is unverified and passes evaluation reasons on", async () => {
    const i = input();
    delete (i.market as { yesSubTitle?: string }).yesSubTitle;
    const r = await make().suggestWorldQuotes(i);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/open price unverified/);
    // subtitle verified but no open-minute candle: quotes, with the evaluation's reasons in the notes
    const ok = await make().suggestWorldQuotes(input());
    if (!ok.ok) throw new Error(ok.reason);
    expect(ok.notes.join(" ")).toMatch(/Evaluation: open price not cross-checked against Phoenix/);
  });

  it("is exposed as an MCP tool", async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(make()).connect(a);
    const c = new Client({ name: "test", version: "0" });
    await c.connect(b);
    const res = await c.callTool({ name: "suggest_world_quotes", arguments: input(5) });
    const out = JSON.parse((res as { content: { text: string }[] }).content[0]?.text ?? "{}");
    expect(out.ok).toBe(true);
    expect(out.quotes.skew).toBeLessThan(0);
  });
  it("refuses non Up/Down markets before fetching anything (barrier fixture)", async () => {
    let fetched = 0;
    const h = make(async () => {
      fetched++;
      return ref;
    });
    const r = await h.suggestWorldQuotes({
      market: fx("WXBTCYR-26LOW-B45K.market"),
      orderbook: fx("WXBTCYR-26LOW-B45K.orderbook"),
      read_at: new Date(NOW_MS - 1000).toISOString(),
      inventory: 0,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/Up\/Down markets only \(got barrier-low\)/);
    expect(fetched).toBe(0);
  });
});

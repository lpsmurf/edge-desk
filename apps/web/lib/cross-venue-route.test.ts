import type { PmUpDown, PolymarketClient } from "@edge-desk/venue-polymarket";
import { describe, expect, it, vi } from "vitest";
import { createCrossVenueHandler, crossVenueVerdict, parseUpDownTicker, pmAskFor } from "./cross-venue-route";

const OPEN = Date.UTC(2026, 11, 8, 14, 0) / 1000;

describe("parseUpDownTicker", () => {
  it("reads asset, window and the UTC open time", () => {
    expect(parseUpDownTicker("WXBTC60M-26DEC081400-60")).toEqual({
      asset: "BTC",
      interval: "1h",
      openTs: OPEN,
    });
    expect(parseUpDownTicker("WXSOL15M-26DEC081415")).toEqual({
      asset: "SOL",
      interval: "15m",
      openTs: OPEN + 900,
    });
  });
  it("rejects other markets, bad dates and misaligned windows", () => {
    expect(parseUpDownTicker("WXFIFAWCM26-26JUL12ARGSUI-ARG")).toBeNull();
    expect(parseUpDownTicker("WXBTC60M-26NOV311400-60")).toBeNull();
    expect(parseUpDownTicker("WXBTC60M-26DEC081415-60")).toBeNull();
    expect(parseUpDownTicker("WXBTC30M-26DEC081400-30")).toBeNull();
  });
});

describe("pmAskFor and crossVenueVerdict", () => {
  it("maps NO/Down to 1 − Up and words the gap", () => {
    expect(pmAskFor("YES", 0.58, 0.6)).toBe(0.6);
    expect(pmAskFor("NO", 0.58, 0.6)).toBeCloseTo(0.42, 10);
    expect(pmAskFor("NO", null, 0.6)).toBeNull();
    expect(crossVenueVerdict(0.5, 0.51)?.text).toMatch(/Agrees/);
    expect(crossVenueVerdict(0.5, 0.56)).toEqual({
      gapCents: 6,
      text: "Differs by 6¢: this side costs more on Polymarket.",
    });
    expect(crossVenueVerdict(null, 0.5)).toBeNull();
  });
});

const event = (over: Partial<PmUpDown> = {}): PmUpDown => ({
  slug: `btc-updown-1h-${OPEN}`,
  upToken: "111",
  downToken: "222",
  upWon: null,
  closed: false,
  startTs: OPEN,
  endTs: OPEN + 3600,
  volumeUsd: 1234,
  description: "",
  ...over,
});

function client(ev: PmUpDown | null) {
  const upDownEvent = vi.fn(async () => ({ data: ev, source: "g", fetchedAtMs: 0 }));
  const book = vi.fn(async () => ({
    data: { tokenId: "111", bid: 0.52, bidSize: 10, ask: 0.54, askSize: 10, bookTsMs: null },
    source: "b",
    fetchedAtMs: Date.UTC(2026, 11, 8, 14, 20),
  }));
  return { pm: { upDownEvent, book } as unknown as PolymarketClient, upDownEvent, book };
}

describe("createCrossVenueHandler", () => {
  it("returns Polymarket's Up book for the same window and caches it for 15 s", async () => {
    const c = client(event());
    let t = 0;
    const h = createCrossVenueHandler(c.pm, () => t);
    const r = await h("WXBTC60M-26DEC081400-60");
    expect(r).toMatchObject({ available: true, upBid: 0.52, upAsk: 0.54, volumeUsd: 1234 });
    expect(r.available && r.upMid).toBeCloseTo(0.53, 10);
    expect(c.upDownEvent).toHaveBeenCalledWith("btc", "1h", OPEN);
    await h("WXBTC60M-26DEC081400-60");
    expect(c.book).toHaveBeenCalledTimes(1);
    t = 16_000;
    await h("WXBTC60M-26DEC081400-60");
    expect(c.book).toHaveBeenCalledTimes(2);
  });
  it("says why when there is nothing to compare", async () => {
    const h = createCrossVenueHandler(client(null).pm);
    expect(await h("WXBTC60M-26DEC081400-60")).toMatchObject({ available: false, reason: /not listed/ });
    expect(await h("WXHYPE60M-26DEC081400-60")).toMatchObject({ available: false, reason: /no HYPE/ });
    expect(await h("nonsense")).toMatchObject({ available: false });
    const shifted = createCrossVenueHandler(client(event({ startTs: OPEN + 3600, endTs: OPEN + 7200 })).pm);
    expect(await shifted("WXBTC60M-26DEC081400-60")).toMatchObject({ available: false, reason: /match/ });
    const closed = createCrossVenueHandler(client(event({ closed: true })).pm);
    expect(await closed("WXBTC60M-26DEC081400-60")).toMatchObject({ available: false, reason: /Closed/ });
  });
  it("turns a Polymarket error into a reason, never a throw", async () => {
    const pm = {
      upDownEvent: vi.fn(async () => {
        throw new Error("Polymarket did not answer within 4000 ms");
      }),
    } as unknown as PolymarketClient;
    expect(await createCrossVenueHandler(pm)("WXETH15M-26DEC081415")).toMatchObject({
      available: false,
      reason: /did not answer/,
    });
  });
});

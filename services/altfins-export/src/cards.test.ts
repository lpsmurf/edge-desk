import { describe, expect, it } from "vitest";
import { buildCards, makePriceAt } from "./cards.js";
import { parseSignals } from "./parse.js";

const H = 3_600_000;
const line = (symbol: string, ts: string, direction = "BULLISH") =>
  JSON.stringify({ symbol, direction, signalKey: "K", signalName: "Key", lastPrice: "1.5", ts });

describe("parseSignals", () => {
  it("skips and counts bad lines", () => {
    const text = [
      line("SOL", "2026-09-22T09:52:59+00:00"),
      "not json",
      "",
      JSON.stringify({
        symbol: "SOL",
        direction: "SIDEWAYS",
        signalKey: "K",
        ts: "2026-09-22T09:52:59+00:00",
      }),
      JSON.stringify({ symbol: "SOL", direction: "BULLISH", signalKey: "K", ts: "garbage" }),
      "[1]",
    ].join("\n");
    const r = parseSignals(text);
    expect(r.signals).toHaveLength(1);
    expect(r.badLines).toBe(4);
    expect(r.signals[0]?.tsMs).toBe(Date.parse("2026-09-22T09:52:59Z"));
    expect(r.signals[0]?.lastPrice).toBe(1.5);
  });
});

describe("makePriceAt", () => {
  it("uses the open of the first candle starting at or after t", () => {
    const p = makePriceAt(
      new Map([
        [
          "SOL",
          [
            { t: 0, o: 5, h: 1, l: 1, c: 10, isFinal: true },
            { t: H, o: 7, h: 1, l: 1, c: 20, isFinal: false },
          ],
        ],
      ]),
    );
    expect(p("SOL", 30 * 60_000)).toBe(7);
    expect(p("SOL", 0)).toBe(5);
    expect(p("SOL", H + 5)).toBeNull();
    expect(p("ETH", 0)).toBeNull();
  });
});

describe("buildCards", () => {
  it("counts excluded signals and is deterministic", () => {
    const candles = Array.from({ length: 200 }, (_, i) => ({
      t: i * H,
      o: 100 + i,
      h: 1,
      l: 1,
      c: 1,
      isFinal: true,
    }));
    const signals = [
      ...Array.from(
        { length: 35 },
        (_, i) => parseSignals(line("SOL", new Date((i + 1) * 2 * H).toISOString())).signals[0],
      ),
      ...parseSignals(line("DOGE2", new Date(3 * H).toISOString())).signals,
    ].filter((s): s is NonNullable<typeof s> => s !== undefined);
    const input = {
      signals,
      badLines: 2,
      phoenixSymbols: new Set(["SOL"]),
      candlesBySymbol: new Map([["SOL", candles]]),
      generatedAt: "2026-12-02T00:00:00Z",
    };
    const a = buildCards(input);
    expect(a).toEqual(buildCards(input));
    expect(a.excluded.unmatchedSymbols).toEqual(["DOGE2"]);
    expect(a.excluded.unmatchedSignals).toBe(1);
    expect(a.excluded.badLines).toBe(2);
    expect(a.cards).toHaveLength(1);
    expect(a.cards[0]?.count).toBe(35);
    expect(a.cards[0]?.horizons[0]?.meanNet).toBeCloseTo(1 / 101 - 0.0007, 2);
    expect(a.pooled).toHaveLength(1);
  });
});

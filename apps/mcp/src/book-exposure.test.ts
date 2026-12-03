// Spec 014: world_book_exposure over the recorded World market objects with a fake Phoenix reference.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { binaryDelta, bridgeExtremes, JUMP_RISK_WARNING, type PhoenixReference } from "@edge-desk/core";
import { describe, expect, it } from "vitest";
import { createHandlers, type ReferenceSource, type WorldBookExposureInput } from "./handlers.js";

const fx = (name: string): Record<string, unknown> =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../../../packages/venue-world/fixtures/mcp/${name}.json`, import.meta.url)),
      "utf8",
    ),
  );

const NOW_MS = 1796314200 * 1000; // 16:10 UTC, 50 min before the hourly close
const WALLET = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const SPOT = 54_650;
const OPEN_REF = 54_600;
const K = 54_578.34959630552;
const YTD = { kind: "low" as const, valueUsd: 47_000, source: "user-confirmed", observedAt: "" };

function make(nowMs = NOW_MS) {
  const ref: ReferenceSource = async (_asset, now, opts) => {
    if (opts?.longVol) {
      const M = 60_000;
      const from = opts.bridgeFromMs ?? now;
      const candles: { t: number; l: number; h: number }[] = [];
      for (let t = Math.floor(from / M) * M; t <= now; t += M) candles.push({ t, l: 52_000, h: 55_000 });
      return {
        spotUsd: SPOT,
        sigmaAnnual: 0.5,
        readAtMs: now - 1000,
        source: "fake Phoenix BTC (14 d hourly)",
        volWindow: "14 d of closed 1h candles (336 hourly returns)",
        bridge: bridgeExtremes(candles, from, now, "fake Phoenix 1m"),
      } as PhoenixReference;
    }
    return {
      spotUsd: SPOT,
      sigmaAnnual: 0.5,
      readAtMs: now - 1000,
      source: "fake Phoenix BTC (120 x 1m)",
      ...(opts?.openTimeMs === 1796313600_000 ? { openRefUsd: OPEN_REF } : {}),
    };
  };
  return createHandlers(
    async () => {
      throw new Error("no scan");
    },
    undefined,
    undefined,
    undefined,
    ref,
    () => nowMs,
    {},
  );
}

const HOURLY = fx("WXBTC60M-26DEC031600-60.market");
const B45K = fx("WXBTCYR-26LOW-B45K.market");
const mintOf = (m: Record<string, unknown>, side: "yes" | "no"): string =>
  (Object.values(m.accounts as object)[0] as Record<string, string>)[
    side === "yes" ? "yesMint" : "noMint"
  ] as string;
const pos = (m: Record<string, unknown>, side: "yes" | "no", contracts: number, nowMs = NOW_MS) => ({
  market: m,
  mint: mintOf(m, side),
  side,
  contracts,
  source: "world_positions + world_filter_outcome_mints (PayBox), passed by agent",
  readAt: new Date(nowMs - 10_000).toISOString(),
});
const input = (over: Partial<WorldBookExposureInput> = {}, nowMs = NOW_MS): WorldBookExposureInput => ({
  wallet: WALLET,
  positionsReadAt: new Date(nowMs - 10_000).toISOString(),
  positions: [pos(HOURLY, "yes", 10, nowMs), pos(B45K, "yes", 50, nowMs)],
  ytdExtremes: { "WXBTCYR-26LOW-B45K": { ...YTD, observedAt: new Date(nowMs - 3 * 3600_000).toISOString() } },
  ...over,
});

describe("world_book_exposure", () => {
  it("two-position book: Up YES long delta, B45K YES short delta, net, capped hedge and prepare_ticket args", async () => {
    const r = await make().worldBookExposure(input());
    if (!r.ok) throw new Error(r.reason);
    const [up, low] = r.lines;
    expect(up?.status).toBe("hedged");
    expect(up?.method).toBe("analytic-updown");
    expect(up?.deltaBtc).toBeGreaterThan(0);
    // Delta w.r.t. raw Phoenix spot with the open-minute basis, as evaluate prices it.
    const expected = binaryDelta({
      S: SPOT,
      K,
      tauSec: 3000,
      sigmaAnnual: 0.5,
      twapSec: 60,
      basis: -(OPEN_REF - K),
    }).delta;
    expect(up?.deltaPerContract).toBeCloseTo(expected, 12);
    expect(low?.status).toBe("hedged");
    expect(low?.method).toBe("analytic-barrier");
    expect(low?.deltaBtc).toBeLessThan(0);
    expect(r.net.hedgeableDeltaBtc).toBeCloseTo((up?.deltaBtc ?? 0) + (low?.deltaBtc ?? 0), 15);
    expect(r.wallet.address).toBe(WALLET);
    expect(r.warning).toBe(JUMP_RISK_WARNING);
    expect(r.spot).toMatchObject({ value: SPOT, source: "fake Phoenix BTC (14 d hourly)" });
    // Every line carries its sources and read times.
    expect(up?.inputs.map((i) => i.name)).toEqual(
      expect.arrayContaining(["contracts", "Phoenix spot", "sigma (annual)", "basis (Phoenix − World open)"]),
    );
    expect(low?.inputs.map((i) => i.name)).toEqual(expect.arrayContaining(["barrier", "YTD low"]));
    expect(r.hedge.suggestionOnly).toBe(true);
    expect(r.hedge.lotSize).toBe(0.0001);
    expect(r.hedge.side).toBe(r.net.hedgeableDeltaBtc > 0 ? "short" : "long");
    // Default ticket limit $100 at the worst price: 100 / 1.005 / 54650 → 0.0018 BTC.
    expect(r.hedge.capped).toBe(true);
    expect(r.hedge.baseUnits).toBe(0.0018);
    expect(r.prepareTicketArgs?.phoenix).toEqual({
      symbol: "BTC",
      side: r.hedge.side === "short" ? "sell" : "buy",
      baseUnits: 0.0018,
      maxSlippageBps: 50,
    });
    expect(r.missing[0]).toMatch(/authority/);
  });

  it("fills authority when given", async () => {
    const r = await make().worldBookExposure(input({ phoenixAuthority: WALLET }));
    if (!r.ok) throw new Error(r.reason);
    expect(r.prepareTicketArgs?.phoenix).toMatchObject({ authority: WALLET });
    expect(r.missing).toEqual([]);
  });

  it("barrier without a YTD extreme: needs YTD extreme, excluded from the hedge", async () => {
    const r = await make().worldBookExposure(input({ ytdExtremes: undefined }));
    if (!r.ok) throw new Error(r.reason);
    const low = r.lines[1];
    expect(low?.status).toBe("unpriced");
    expect(low?.reason).toMatch(/needs YTD extreme/);
    expect(low?.includedInHedge).toBe(false);
    expect(r.net.hedgeableDeltaBtc).toBe(r.lines[0]?.deltaBtc);
  });

  it("a YTD low already through the barrier: touched, delta 0", async () => {
    const r = await make().worldBookExposure(
      input({
        ytdExtremes: {
          "WXBTCYR-26LOW-B45K": {
            ...YTD,
            valueUsd: 44_000,
            observedAt: new Date(NOW_MS - 3600_000).toISOString(),
          },
        },
      }),
    );
    if (!r.ok) throw new Error(r.reason);
    expect(r.lines[1]).toMatchObject({ status: "touched", deltaBtc: 0, includedInHedge: false });
  });

  it("≤ 10 min to close: high gamma, shown, excluded", async () => {
    const now = (1796317200 - 300) * 1000;
    const r = await make(now).worldBookExposure(input({ positions: [pos(HOURLY, "yes", 10, now)] }, now));
    if (!r.ok) throw new Error(r.reason);
    expect(r.lines[0]).toMatchObject({ status: "high-gamma", includedInHedge: false });
    expect(r.lines[0]?.deltaBtc).toBeGreaterThan(0);
    expect(r.hedge.side).toBeNull();
    expect(r.prepareTicketArgs).toBeNull();
  });

  it("non-BTC and non-crypto markets: no BTC exposure", async () => {
    const accounts = (yes: string, no: string) => ({ X: { yesMint: yes, noMint: no } });
    const eth = {
      ...HOURLY,
      ticker: "WXETH60M-26DEC031600-60",
      eventTicker: "WXETH60M-26DEC031600",
      accounts: accounts(
        "So11111111111111111111111111111111111111112",
        "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      ),
    };
    const sports = {
      ...HOURLY,
      ticker: "WNBA-26DEC03-LAL",
      eventTicker: "WNBA-26DEC03",
      rulesPrimary: { template: "Resolves YES if the Lakers win.", tokens: {} },
      accounts: accounts(
        "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
        "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So",
      ),
    };
    const r = await make().worldBookExposure(
      input({
        positions: [
          { ...pos(eth, "yes", 3), mint: "So11111111111111111111111111111111111111112" },
          { ...pos(sports, "yes", 3), mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" },
        ],
      }),
    );
    if (!r.ok) throw new Error(r.reason);
    expect(r.lines.map((l) => [l.status, l.reason])).toEqual([
      ["no-exposure", "no BTC exposure: ETH market, not BTC"],
      ["no-exposure", "no BTC exposure: not a crypto market"],
    ]);
    expect(r.hedge.reason).toMatch(/no hedge needed/);
  });

  it("refuses invalid input", async () => {
    const h = make();
    expect(await h.worldBookExposure(input({ wallet: "nope" }))).toMatchObject({ ok: false });
    const dup = await h.worldBookExposure(
      input({ positions: [pos(HOURLY, "yes", 1), pos(HOURLY, "yes", 1)] }),
    );
    expect(dup).toMatchObject({ ok: false, reason: expect.stringMatching(/duplicate mint/) });
    expect(await h.worldBookExposure(input({ maxSlippageBps: 999 }))).toMatchObject({ ok: false });
  });
});

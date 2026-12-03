// Spec 014: world_book_exposure over the recorded World market objects with a fake Phoenix reference.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { binaryDelta, bridgeExtremes, JUMP_RISK_WARNING, type PhoenixReference } from "@edge-desk/core";
import { describe, expect, it } from "vitest";
import {
  assembleWorldBook,
  createHandlers,
  type ReferenceSource,
  type WorldBookExposureInput,
} from "./handlers.js";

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

interface FakeOpts {
  /** Phoenix reference age (ms) at the time it is returned. */
  refAgeMs?: number;
  /** Long-vol reads without a 1m bridge. */
  noBridge?: boolean;
  /** Each Phoenix read returns a spot 10 USD higher than the previous one. */
  driftSpot?: boolean;
  /** Clock advance (ms) during each Phoenix read. */
  fetchMs?: number;
}

function make(nowMs = NOW_MS, o: FakeOpts = {}) {
  const clock = { now: nowMs };
  const calls: string[] = [];
  const ref: ReferenceSource = async (_asset, now, opts) => {
    calls.push(opts?.longVol ? "long" : "short");
    const spotUsd = SPOT + (o.driftSpot ? 10 * (calls.length - 1) : 0);
    const readAtMs = clock.now - (o.refAgeMs ?? 1000);
    clock.now += o.fetchMs ?? 0;
    if (opts?.longVol) {
      const M = 60_000;
      const from = opts.bridgeFromMs ?? now;
      const candles: { t: number; l: number; h: number }[] = [];
      for (let t = Math.floor(from / M) * M; t <= now; t += M) candles.push({ t, l: 52_000, h: 55_000 });
      return {
        spotUsd,
        sigmaAnnual: 0.5,
        readAtMs,
        source: "fake Phoenix BTC (14 d hourly)",
        volWindow: "14 d of closed 1h candles (336 hourly returns)",
        ...(o.noBridge ? {} : { bridge: bridgeExtremes(candles, from, now, "fake Phoenix 1m") }),
      } as PhoenixReference;
    }
    return {
      spotUsd,
      sigmaAnnual: 0.5,
      readAtMs,
      source: "fake Phoenix BTC (120 x 1m)",
      ...(opts?.openTimeMs === 1796313600_000 ? { openRefUsd: OPEN_REF } : {}),
    };
  };
  const h = createHandlers(
    async () => {
      throw new Error("no scan");
    },
    undefined,
    undefined,
    undefined,
    ref,
    () => clock.now,
    {},
  );
  return Object.assign(h, { calls, clock });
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
  rawPositions: rawPositions(nowMs),
  ...over,
});
/** The recorded (empty-wallet) world_positions payload, re-addressed and re-timed: only address/as_of/coverage are read. */
const rawPositions = (nowMs = NOW_MS) => ({
  ...fx("positions/world_positions.empty"),
  address: WALLET,
  as_of: new Date(nowMs - 10_000).toISOString(),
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
    expect(r.spot).toMatchObject({ value: SPOT, source: "fake Phoenix BTC (120 x 1m)" });
    // Every line carries its sources and read times.
    expect(up?.inputs.map((i) => i.name)).toEqual(
      expect.arrayContaining(["contracts", "Phoenix spot", "sigma (annual)", "basis (Phoenix − World open)"]),
    );
    expect(low?.inputs.map((i) => i.name)).toEqual(expect.arrayContaining(["barrier", "YTD low"]));
    expect(r.hedge?.suggestionOnly).toBe(true);
    expect(r.hedge?.lotSize).toBe(0.0001);
    expect(r.hedge?.side).toBe(r.net.hedgeableDeltaBtc > 0 ? "short" : "long");
    // Default ticket limit $100 at the worst price: 100 / 1.005 / 54650 → 0.0018 BTC.
    expect(r.hedge?.capped).toBe(true);
    expect(r.hedge?.baseUnits).toBe(0.0018);
    expect(r.prepareTicketArgs?.phoenix).toEqual({
      symbol: "BTC",
      side: r.hedge?.side === "short" ? "sell" : "buy",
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
    expect(r.hedge).toBeNull();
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
    expect(r.hedge).toBeNull();
  });

  it("review 1: Phoenix 60 s old → stale lines, no hedge object, no args", async () => {
    const r = await make(NOW_MS, { refAgeMs: 60_000 }).worldBookExposure(
      input({ positions: [pos(HOURLY, "yes", 10)], ytdExtremes: undefined }),
    );
    if (!r.ok) throw new Error(r.reason);
    expect(r.lines[0]).toMatchObject({ status: "stale", deltaBtc: 0, includedInHedge: false });
    expect(r.net.hedgeableDeltaBtc).toBe(0);
    expect(r.hedge).toBeNull();
    expect(r.prepareTicketArgs).toBeNull();
  });

  it("review 1: Phoenix ages past the limit before the response → stale at response time", async () => {
    // Hourly read at t0 (fresh when evaluated at t0+6 s); the barrier read takes another 6 s, so by the
    // response the shared spot is 12 s old (limit 10 s).
    const h = make(NOW_MS, { refAgeMs: 0, fetchMs: 6_000 });
    const r = await h.worldBookExposure(input());
    if (!r.ok) throw new Error(r.reason);
    expect(r.lines[0]?.status).toBe("stale");
    expect(r.lines[0]?.reason).toMatch(/stale reference: Phoenix/);
    expect(r.hedge).toBeNull();
  });

  it("review 1: positions read 1 h ago (or in 2020) are refused", async () => {
    const h = make();
    const old = new Date(NOW_MS - 3600_000).toISOString();
    expect(await h.worldBookExposure(input({ positionsReadAt: "2020-01-01T00:00:00Z" }))).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/positionsReadAt is .* old/),
    });
    const stalePos = { ...pos(HOURLY, "yes", 10), readAt: old };
    expect(await h.worldBookExposure(input({ positions: [stalePos] }))).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/readAt is .* old/),
    });
  });

  it("review 2: barrier with no Phoenix bridge → inputs withheld, excluded, no hedge", async () => {
    const r = await make(NOW_MS, { noBridge: true }).worldBookExposure(
      input({
        positions: [pos(B45K, "yes", 100)],
        ytdExtremes: {
          "WXBTCYR-26LOW-B45K": { ...YTD, observedAt: new Date(NOW_MS - 3600_000).toISOString() },
        },
      }),
    );
    if (!r.ok) throw new Error(r.reason);
    expect(r.lines[0]).toMatchObject({ status: "inputs-withheld", deltaBtc: 0, includedInHedge: false });
    expect(r.lines[0]?.reason).toMatch(/no Phoenix candles bridge/);
    expect(r.hedge).toBeNull();
    expect(r.prepareTicketArgs).toBeNull();
  });

  it("review 3: one Phoenix read per asset + window; every line and the hedge use the same spot", async () => {
    const h = make(NOW_MS, { driftSpot: true });
    const r = await h.worldBookExposure(
      input({ positions: [pos(HOURLY, "yes", 10), pos(HOURLY, "no", 4), pos(B45K, "yes", 50)] }),
    );
    if (!r.ok) throw new Error(r.reason);
    expect(h.calls).toEqual(["short", "long"]);
    const spots = r.lines.map((l) => l.inputs.find((i) => i.name === "Phoenix spot")?.value);
    expect(spots).toEqual([SPOT, SPOT, SPOT]);
    expect(r.spot?.value).toBe(SPOT);
    expect(r.hedge?.notionalUsd).toBeCloseTo((r.hedge?.baseUnits ?? 0) * SPOT, 9);
  });

  it("review 4: 601 s to close at the start but 599 s after the Phoenix read → high gamma", async () => {
    const start = (1796317200 - 601) * 1000;
    const h = make(start, { refAgeMs: 0, fetchMs: 2000 });
    const r = await h.worldBookExposure(
      input({ positions: [pos(HOURLY, "yes", 10, start)], ytdExtremes: undefined }, start),
    );
    if (!r.ok) throw new Error(r.reason);
    expect(r.lines[0]).toMatchObject({ status: "high-gamma", includedInHedge: false });
    expect(r.lines[0]?.timeToCloseSec).toBeLessThanOrEqual(600);
    expect(r.hedge).toBeNull();
  });

  it("review 5: no rawPositions → completeness unverified, hedge indicative only, no args", async () => {
    const r = await make().worldBookExposure(input({ rawPositions: undefined }));
    if (!r.ok) throw new Error(r.reason);
    expect(r.bookCompleteness.verified).toBe(false);
    expect(r.notes[0]).toMatch(/BOOK COMPLETENESS UNVERIFIED/);
    expect(r.hedge?.indicativeOnly).toBe(true);
    expect(r.hedge?.side).not.toBeNull();
    expect(r.prepareTicketArgs).toBeNull();
  });

  it("review 7: hedge signer different from the World wallet is called out", async () => {
    const other = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const r = await make().worldBookExposure(input({ phoenixAuthority: other }));
    if (!r.ok) throw new Error(r.reason);
    expect(r.wallet.hedgeSigner).toMatch(/differs from the World wallet/);
    expect(r.notes.join(" ")).toMatch(/may be a different wallet/);
  });

  it("re-check P1: World reads age past their limits during later fetches (one clock after all reads)", async () => {
    // positionsReadAt and as_of 119 s old at the start; each Phoenix read takes 2 s → 121 s at assembly.
    const h1 = make(NOW_MS, { refAgeMs: 0, fetchMs: 2000 });
    const old = new Date(NOW_MS - 119_000).toISOString();
    const r1 = await h1.worldBookExposure(
      input({
        positionsReadAt: old,
        rawPositions: { ...rawPositions(), as_of: old },
        positions: [pos(HOURLY, "yes", 10)],
        ytdExtremes: undefined,
      }),
    );
    expect(r1).toMatchObject({ ok: false, reason: expect.stringMatching(/old at response time/) });
    // Hourly row read 27 s before the start; two reads of 2 s → 31 s, past the 30 s World limit near close.
    const h2 = make(NOW_MS, { refAgeMs: 0, fetchMs: 2000 });
    const row = { ...pos(HOURLY, "yes", 10), readAt: new Date(NOW_MS - 27_000).toISOString() };
    const r2 = await h2.worldBookExposure(input({ positions: [row, pos(B45K, "yes", 50)] }));
    if (!r2.ok) throw new Error(r2.reason);
    expect(r2.lines[0]?.status).toBe("stale");
    expect(r2.lines[0]?.reason).toMatch(/stale World data/);
    expect(r2.lines[0]?.includedInHedge).toBe(false);
  });

  it("re-check P2: barrier bridge stops covering the current minute during another position's read", async () => {
    // Start 16:10:58; the B45K read (bridge up to 16:10:58) takes 1.5 s, the hourly read ends 16:11:01.
    const start = 1796314258_000;
    const h = make(start, { refAgeMs: 0, fetchMs: 1500 });
    const r = await h.worldBookExposure(
      input(
        {
          positions: [pos(B45K, "yes", 100, start), pos(HOURLY, "yes", 10, start)],
          ytdExtremes: {
            "WXBTCYR-26LOW-B45K": { ...YTD, observedAt: new Date(start - 3600_000).toISOString() },
          },
        },
        start,
      ),
    );
    if (!r.ok) throw new Error(r.reason);
    expect(h.clock.now).toBe(start + 3000);
    expect(r.lines[0]).toMatchObject({ status: "inputs-withheld", includedInHedge: false, deltaBtc: 0 });
    expect(r.lines[0]?.reason).toMatch(/does not reach the current minute/);
    // The hedge offsets only the hourly line.
    expect(r.net.hedgeableDeltaBtc).toBe(r.lines[1]?.deltaBtc);
    expect(r.hedge?.side).toBe("short");
  });

  it("guard: phase 2 (all checks + hedge after the one clock sample) is synchronous", () => {
    expect(assembleWorldBook.constructor.name).toBe("Function");
    const src = readFileSync(fileURLToPath(new URL("./handlers.ts", import.meta.url)), "utf8");
    const body = src.slice(
      src.indexOf("export function assembleWorldBook("),
      src.indexOf("export function createHandlers("),
    );
    expect(body).not.toMatch(/\bawait\b|\bclock\(|Date\.now\(/);
    const handler = src.slice(
      src.indexOf("// Phase 2: one clock sample"),
      src.indexOf("async recordWorldFill("),
    );
    expect(handler).not.toMatch(/\bawait\b/);
    expect(handler.match(/clock\(\)/g)).toHaveLength(1);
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

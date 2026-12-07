import {
  DEFAULT_TICKET_LIMITS,
  encodeBase58,
  PHOENIX_MARKETS,
  TxCheckError,
  verifyOrderTx,
} from "@edge-desk/ticket";
import {
  assembleUnsignedTx,
  computeUnitLimitIx,
  type MarginPreview,
  type MarketOrderSummary,
  PHOENIX_GLOBAL_CONFIG_ID,
  PHOENIX_LOG_AUTHORITY_ID,
  PHOENIX_PROGRAM_ID,
  PhoenixOrderError,
  PhoenixTimeoutError,
  PLACE_MARKET_ORDER_DISCRIMINATOR,
  placeMarketOrderData,
  traderAccountFor,
} from "@edge-desk/venue-phoenix";
import { describe, expect, it, vi } from "vitest";
import { RpcError, type SimulationResult } from "./solana-rpc";
import { handleTicketRequest, limitsFromEnv, type TicketRouteDeps } from "./ticket-route";

const AUTHORITY = "BfM8RnuY8ZfCCnhUf6UR1F4BLU2fTVg5vgx7PirCGyu9";
const T = Date.parse("2026-12-03T00:00:00Z");
/** The pinned SOL market (tick 100, 2 lot decimals): the checker uses it, not the summary. */
const SOL = PHOENIX_MARKETS.SOL as (typeof PHOENIX_MARKETS)[string];
const MARKET = SOL.marketAccount;

const summary = (over: Partial<MarketOrderSummary> = {}): MarketOrderSummary => ({
  symbol: "SOL",
  side: "short",
  baseUnits: 0.01,
  baseLots: "1",
  markPriceUsd: 70,
  markFetchedAt: new Date(T).toISOString(),
  oraclePriceUsd: 70.05,
  worstPriceUsd: 69.65,
  priceInTicks: "6965",
  tickSize: SOL.tickSize,
  baseLotsDecimals: SOL.baseLotsDecimals,
  marketAccount: MARKET,
  maxSlippageBps: 50,
  notionalUsd: 0.7,
  takerFeeRate: 0.00035,
  takerFeeUsd: 0.000245,
  builderFeeUsd: 0,
  builderBps: 0,
  estFeeUsd: 0.000245,
  maxFeeUsd: 0.000245,
  flight: false,
  feePayer: AUTHORITY,
  traderAccount: "CrhWhzxEohhjooVdd8G9ZQnyWg9Kpuo2fmqWHhtZvEq2",
  recentBlockhash: "CLPcwsm7PBJrhbNjsuHKZeNw9zC6XCYXSDeTLhCiEjmF",
  lastValidBlockHeight: "1",
  source: "phoenix",
  builtAt: new Date(T).toISOString(),
  expiresAt: new Date(T + 30_000).toISOString(),
  ...over,
});

const margin: MarginPreview = { available: false, reason: "api-error" };
const simOk: SimulationResult = {
  ok: true,
  err: null,
  logs: ["Program log: ok"],
  unitsConsumed: 339_234,
  source: "solana-rpc",
  simulatedAt: new Date(T).toISOString(),
};

function deps(over: Partial<TicketRouteDeps> = {}): TicketRouteDeps {
  return {
    build: vi.fn(async () => ({ order: { txBase64: "AQAB", summary: summary() }, margin })),
    simulate: vi.fn(async () => simOk),
    verify: vi.fn(() => undefined),
    limits: { ...DEFAULT_TICKET_LIMITS },
    timeoutMs: 5000,
    ...over,
  };
}

const body = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    authority: AUTHORITY,
    symbol: "SOL",
    side: "short",
    baseUnits: "0.01",
    maxSlippageBps: 50,
    ...over,
  });

describe("POST /api/ticket/phoenix handler", () => {
  it("returns the unsigned tx, summary, margin and simulation for a valid request", async () => {
    const d = deps();
    const r = await handleTicketRequest(body(), d);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ txBase64: "AQAB", margin, simulation: { ok: true, logs: [] } });
    expect(d.build).toHaveBeenCalledWith(
      { authority: AUTHORITY, symbol: "SOL", side: "short", baseUnits: "0.01", maxSlippageBps: 50 },
      { timeoutMs: 5000 },
    );
    expect(d.simulate).toHaveBeenCalledWith("AQAB");
  });

  it("passes numeric sizes as exact decimal text", async () => {
    const d = deps();
    await handleTicketRequest(body({ baseUnits: 0.29 }), d);
    expect(vi.mocked(d.build).mock.calls[0]?.[0].baseUnits).toBe("0.29");
  });

  it("rejects a bad authority without echoing it and without building", async () => {
    for (const authority of [
      "not-a-key",
      "BfM8RnuY8ZfCCnhUf6UR1F4BLU2fTVg",
      "0".repeat(44),
      `<script>${"1".repeat(30)}`,
    ]) {
      const d = deps();
      const r = await handleTicketRequest(body({ authority }), d);
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ code: expect.stringMatching(/invalid-authority|invalid-input/) });
      expect(JSON.stringify(r.body)).not.toContain(authority);
      expect(d.build).not.toHaveBeenCalled();
    }
  });

  it("rejects bad JSON, unknown fields and bad values with field paths only", async () => {
    expect((await handleTicketRequest("{", deps())).body).toMatchObject({ code: "invalid-json" });
    const r = await handleTicketRequest(body({ side: "up", baseUnits: "-1", extra: "secret" }), deps());
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: "invalid-input" });
    expect(JSON.stringify(r.body)).not.toContain("secret");
    expect((r.body as { fields: string[] }).fields).toEqual(expect.arrayContaining(["side", "baseUnits"]));
    const big = await handleTicketRequest("x".repeat(5000), deps());
    expect((await handleTicketRequest("é".repeat(2100), deps())).status).toBe(413); // bytes, not chars
    expect(big.status).toBe(413);
  });

  it("refuses slippage above the limit before building", async () => {
    const d = deps();
    const r = await handleTicketRequest(body({ maxSlippageBps: 51 }), d);
    expect(r).toMatchObject({ status: 422, body: { code: "over-limit" } });
    expect(d.build).not.toHaveBeenCalled();
  });

  it("refuses an over-notional order and does not return its transaction", async () => {
    const d = deps({
      build: vi.fn(async () => ({
        order: {
          txBase64: "AQAB",
          summary: summary({ baseUnits: 2, markPriceUsd: 70, worstPriceUsd: 70.35, notionalUsd: 140 }),
        },
        margin,
      })),
    });
    const r = await handleTicketRequest(body({ baseUnits: "2" }), d);
    expect(r).toMatchObject({ status: 422, body: { code: "over-limit" } });
    expect(JSON.stringify(r.body)).not.toContain("AQAB");
    expect(d.simulate).not.toHaveBeenCalled();
  });

  it("refuses a short above the price-independent size cap before building (audit A-1)", async () => {
    // Real SOL ~$70; a fake mark of $0.07 would make 600 SOL look like $42.
    const d = deps({
      build: vi.fn(async () => ({
        order: {
          txBase64: "AQAB",
          summary: summary({
            baseUnits: 600,
            markPriceUsd: 0.07,
            worstPriceUsd: 0.0696,
            oraclePriceUsd: 0.07,
          }),
        },
        margin,
      })),
    });
    const r = await handleTicketRequest(body({ baseUnits: "600" }), d);
    expect(r).toMatchObject({
      status: 422,
      body: { code: "over-limit", message: expect.stringMatching(/5 SOL cap/) },
    });
    expect(d.build).not.toHaveBeenCalled();
    expect(JSON.stringify(r.body)).not.toContain("AQAB");
  });

  it("refuses a built order whose mark is 5 % off the oracle (audit A-1)", async () => {
    const d = deps({
      build: vi.fn(async () => ({
        order: { txBase64: "AQAB", summary: summary({ oraclePriceUsd: 73.7 }) },
        margin,
      })),
    });
    const r = await handleTicketRequest(body(), d);
    expect(r).toMatchObject({
      status: 422,
      body: { code: "price-check", message: expect.stringMatching(/differs from oracle/) },
    });
    expect(JSON.stringify(r.body)).not.toContain("AQAB");
    expect(d.simulate).not.toHaveBeenCalled();
  });

  it("refuses a built order with no oracle price (audit A-1)", async () => {
    const d = deps({
      build: vi.fn(async () => ({
        order: { txBase64: "AQAB", summary: summary({ oraclePriceUsd: undefined as unknown as number }) },
        margin,
      })),
    });
    expect(await handleTicketRequest(body(), d)).toMatchObject({
      status: 422,
      body: { code: "price-check" },
    });
  });

  it("uses the worst price for the notional limit on a long", async () => {
    const d = deps({
      build: vi.fn(async () => ({
        order: {
          txBase64: "AQAB",
          summary: summary({
            side: "long",
            baseUnits: 1,
            markPriceUsd: 99.9,
            oraclePriceUsd: 99.9,
            worstPriceUsd: 100.4,
          }),
        },
        margin,
      })),
    });
    expect((await handleTicketRequest(body({ side: "long", baseUnits: "1" }), d)).body).toMatchObject({
      code: "over-limit",
    });
  });

  it("returns simulation-failed with trimmed logs and no transaction", async () => {
    const d = deps({
      simulate: vi.fn(async () => ({
        ...simOk,
        ok: false,
        err: '{"InstructionError":[1,{"Custom":6001}]}',
        logs: ["Program log: insufficient collateral"],
      })),
    });
    const r = await handleTicketRequest(body(), d);
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({
      code: "simulation-failed",
      logs: ["Program log: insufficient collateral"],
      err: '{"InstructionError":[1,{"Custom":6001}]}',
    });
    expect("txBase64" in r.body).toBe(false);
  });

  it("maps an upstream timeout in the build to upstream-timeout", async () => {
    const d = deps({
      build: vi.fn(async () => {
        throw new PhoenixOrderError("api-error", { cause: new PhoenixTimeoutError("trader state", 5000) });
      }),
    });
    expect(await handleTicketRequest(body(), d)).toMatchObject({
      status: 504,
      body: { code: "upstream-timeout" },
    });
  });

  it("maps an RPC timeout in the simulation to upstream-timeout", async () => {
    const d = deps({
      simulate: vi.fn(async () => {
        throw new RpcError("upstream-timeout");
      }),
    });
    expect(await handleTicketRequest(body(), d)).toMatchObject({
      status: 504,
      body: { code: "upstream-timeout" },
    });
  });

  it("keeps Phoenix codes and the onboarding steps", async () => {
    const d = deps({
      build: vi.fn(async () => {
        throw new PhoenixOrderError("account-not-activated", { onboarding: "Activate on phoenix.trade" });
      }),
    });
    expect(await handleTicketRequest(body(), d)).toMatchObject({
      status: 409,
      body: { code: "account-not-activated", onboarding: "Activate on phoenix.trade" },
    });
  });

  it("never leaks unknown error text", async () => {
    const d = deps({
      build: vi.fn(async () => {
        throw new Error("https://rpc.example/?api-key=SECRET failed");
      }),
    });
    const r = await handleTicketRequest(body(), d);
    expect(r.body).toMatchObject({ code: "order-build-failed" });
    expect(JSON.stringify(r.body)).not.toContain("SECRET");
  });

  it("checks the real bytes and the trader PDA, and refuses tampering before simulating", async () => {
    const trader = await traderAccountFor(AUTHORITY);
    const k = (n: number) => encodeBase58(new Uint8Array(32).fill(n));
    const built = placeMarketOrderData({
      side: "short",
      baseUnits: "0.01",
      priceLimitUsd: 69.65,
      tickSize: SOL.tickSize,
      baseLotsDecimals: SOL.baseLotsDecimals,
    });
    const phoenixIx = (traderAccount: string, data: Uint8Array = built.data) => ({
      programAddress: PHOENIX_PROGRAM_ID,
      accounts: [
        { address: PHOENIX_PROGRAM_ID, role: 0 },
        { address: PHOENIX_LOG_AUTHORITY_ID, role: 0 },
        { address: PHOENIX_GLOBAL_CONFIG_ID, role: 1 },
        { address: AUTHORITY, role: 2 },
        { address: traderAccount, role: 1 },
        ...[k(10), k(11), k(12), MARKET, k(14)].map((address) => ({ address, role: 1 })),
      ],
      data,
    });
    const spl = {
      programAddress: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
      accounts: [{ address: AUTHORITY, role: 3 }],
      data: new Uint8Array([3, 1, 0, 0, 0, 0, 0, 0, 0]),
    };
    const make = (ixs: unknown[]) =>
      assembleUnsignedTx({
        feePayer: AUTHORITY,
        instructions: [computeUnitLimitIx(800_000), ...ixs] as never,
        blockhash: "CLPcwsm7PBJrhbNjsuHKZeNw9zC6XCYXSDeTLhCiEjmF",
        lastValidBlockHeight: 1n,
      });
    // The same check the route wires up: re-derive the PDA, compare with the summary and the bytes.
    const real = (txBase64: string, claimed = trader, over: Partial<MarketOrderSummary> = {}) =>
      deps({
        build: vi.fn(async () => ({
          order: { txBase64, summary: summary({ traderAccount: claimed, ...over }) },
          margin,
        })),
        verify: async (tx, expected) => {
          const traderAccount = await traderAccountFor(expected.feePayer);
          if (expected.traderAccount !== traderAccount) throw new TxCheckError("trader-account");
          verifyOrderTx(tx, { ...expected, traderAccount });
        },
      });
    const flippedSide = built.data.slice();
    flippedSide[9] = 0;
    expect((await handleTicketRequest(body(), real(make([phoenixIx(trader)])))).status).toBe(200);
    for (const bad of [
      real(make([phoenixIx(trader), spl])),
      real(make([phoenixIx(k(20))])),
      real(make([phoenixIx(k(20))]), k(20)),
      // Bytes that are just the discriminator + tag, or carry a different order than the summary.
      real(make([phoenixIx(trader, new Uint8Array([...PLACE_MARKET_ORDER_DISCRIMINATOR, 2, 0]))])),
      real(make([phoenixIx(trader, flippedSide)])),
      real(make([phoenixIx(trader)]), trader, { marketAccount: k(30) }),
      real(make([phoenixIx(trader)]), trader, { recentBlockhash: k(31) }),
      // Coordinated tampering: 100× the lots, shown as the same size with 2 more lot decimals.
      real(make([phoenixIx(trader)]), trader, { baseLots: "100", baseLotsDecimals: 4 }),
      real(make([phoenixIx(trader)]), trader, { tickSize: 1, priceInTicks: "696500" }),
      real(make([phoenixIx(trader)]), trader, { recentBlockhash: "" }),
      // A summary that differs from the request (long asked, short summarised) never reaches verify.
      real(make([phoenixIx(trader)]), trader, { side: "long" }),
    ]) {
      const r = await handleTicketRequest(body(), bad);
      expect(r).toMatchObject({ status: 500, body: { code: "unsafe-transaction" } });
      expect(JSON.stringify(r.body)).not.toContain("txBase64");
      expect(bad.simulate).not.toHaveBeenCalled();
    }
  });
});

describe("limitsFromEnv", () => {
  it("defaults and accepts valid overrides only", () => {
    expect(limitsFromEnv({})).toEqual(DEFAULT_TICKET_LIMITS);
    expect(limitsFromEnv({ TICKET_MAX_NOTIONAL_USD: "25", TICKET_MAX_SLIPPAGE_BPS: "20" })).toMatchObject({
      maxNotionalUsd: 25,
      maxSlippageBps: 20,
    });
    expect(limitsFromEnv({ TICKET_MAX_NOTIONAL_USD: "-1", TICKET_MAX_SLIPPAGE_BPS: "1.5" })).toEqual(
      DEFAULT_TICKET_LIMITS,
    );
  });

  it("never raises the notional above the $100 hard cap", () => {
    expect(limitsFromEnv({ TICKET_MAX_NOTIONAL_USD: "1000" }).maxNotionalUsd).toBe(100);
  });
});

import {
  assembleUnsignedTx,
  computeUnitLimitIx,
  PHOENIX_GLOBAL_CONFIG_ID,
  PHOENIX_LOG_AUTHORITY_ID,
  PHOENIX_PROGRAM_ID,
  placeMarketOrderData,
  PLACE_MARKET_ORDER_DISCRIMINATOR as SDK_PLACE_MARKET_ORDER,
  WITHDRAW_FUNDS_DISCRIMINATOR,
} from "@edge-desk/venue-phoenix";
import { describe, expect, it } from "vitest";
import { encodeBase58 } from "./base58.js";
import {
  COMPUTE_BUDGET_PROGRAM,
  decodeMarketOrderData,
  type ExpectedMarketOrder,
  PHOENIX_GLOBAL_CONFIG,
  PHOENIX_LOG_AUTHORITY,
  PHOENIX_PROGRAM,
  PLACE_MARKET_ORDER_DISCRIMINATOR,
  verifyOrderTx,
} from "./verify-tx.js";

// Public keys only. Roles: 0 readonly, 1 writable, 2 readonly signer, 3 writable signer.
const PAYER = "BfM8RnuY8ZfCCnhUf6UR1F4BLU2fTVg5vgx7PirCGyu9";
const OTHER = "BdHBxJjFrR8Ra6wQfp3P5VyinXm7u2EcJ1CRwtN38BBA";
const key = (n: number) => encodeBase58(new Uint8Array(32).fill(n));
const TRADER = key(6); // the payer's trader PDA, as the caller derives it
const FOREIGN_TRADER = key(16);
const [PERP_MAP, GTI, ATB, ORDERBOOK, SPLINES, VICTIM] = [
  key(10),
  key(11),
  key(12),
  key(13),
  key(14),
  key(8),
];
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const BLOCKHASH = "CLPcwsm7PBJrhbNjsuHKZeNw9zC6XCYXSDeTLhCiEjmF";
// A real order, built and encoded by the SDK: short 0.01 SOL, limit $69.65 (tick 1, 2 lot decimals).
const BUILT = placeMarketOrderData({
  side: "short",
  baseUnits: "0.01",
  priceLimitUsd: 69.65,
  tickSize: 1,
  baseLotsDecimals: 2,
});
const ORDER: ExpectedMarketOrder = {
  side: "short",
  baseLots: BUILT.numBaseLots.toString(),
  priceInTicks: BUILT.priceInTicks.toString(),
  marketAccount: ORDERBOOK,
};
const E = { feePayer: PAYER, traderAccount: TRADER, order: ORDER, recentBlockhash: BLOCKHASH };

type Ix = Parameters<typeof assembleUnsignedTx>[0]["instructions"][number];
const ix = (program: string, accounts: [string, number][], data: number[] = [1, 2, 3]): Ix =>
  ({
    programAddress: program,
    accounts: accounts.map(([address, role]) => ({ address, role })),
    data: new Uint8Array(data),
  }) as unknown as Ix;

const ORDER_DATA = [...BUILT.data];
/** PlaceMarketOrder with the SDK's account layout (buildPlaceMarketOrderIx). */
const phoenixIx = (o: { trader?: string; data?: number[]; extra?: [string, number][] } = {}) =>
  ix(
    PHOENIX_PROGRAM,
    [
      [PHOENIX_PROGRAM, 0],
      [PHOENIX_LOG_AUTHORITY, 0],
      [PHOENIX_GLOBAL_CONFIG, 1],
      [PAYER, 2],
      [o.trader ?? TRADER, 1],
      [PERP_MAP, 1],
      [GTI, 1],
      [ATB, 1],
      [ORDERBOOK, 1],
      [SPLINES, 1],
      ...(o.extra ?? []),
    ],
    o.data ?? ORDER_DATA,
  );

const tx = (instructions: Ix[], feePayer = PAYER) =>
  assembleUnsignedTx({ feePayer, instructions, blockhash: BLOCKHASH, lastValidBlockHeight: 1n });

const good = () => tx([computeUnitLimitIx(800_000), phoenixIx()]);
const withData = (data: number[]) => tx([computeUnitLimitIx(800_000), phoenixIx({ data })]);
/** Offsets in the IOC packet after discriminator (8) + tag (1). */
const SIDE_AT = 9;
const PRICE_AT = 10; // Option tag, then u64
const LOTS_AT = 19;
const setU64 = (d: number[], at: number, v: bigint) => {
  for (let i = 0; i < 8; i++) d[at + i] = Number((v >> BigInt(8 * i)) & 0xffn);
  return d;
};
const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const code = (f: () => unknown) => {
  try {
    f();
    return "ok";
  } catch (e) {
    return (e as { code?: string }).code;
  }
};

describe("decodeMarketOrderData", () => {
  it("decodes the SDK's own encoding of a built order", () => {
    expect(BUILT.data.length).toBe(8 + 1 + 1 + 9 + 8 + 1 + 8 + 8 + 1 + 1 + 16 + 1 + 1 + 1);
    const d = decodeMarketOrderData(BUILT.data);
    expect(d).toEqual({
      side: "short",
      priceInTicks: BUILT.priceInTicks,
      numBaseLots: 1n,
      numQuoteLots: null,
      minBaseLotsToFill: 1n,
      minQuoteLotsToFill: 1n,
      selfTradeBehavior: 0,
      matchLimit: null,
      clientOrderId: 0n,
      lastValidSlot: null,
      orderFlags: 0,
      cancelExisting: false,
    });
    expect(BUILT.priceInTicks).toBe(696_500n);
  });

  it("decodes a long order with Some/None options in the right places", () => {
    const b = placeMarketOrderData({
      side: "long",
      baseUnits: "1.5",
      priceLimitUsd: 120.5,
      tickSize: 1,
      baseLotsDecimals: 2,
    });
    const d = decodeMarketOrderData(b.data);
    expect(d.side).toBe("long");
    expect(d.numBaseLots).toBe(150n);
    expect(d.priceInTicks).toBe(b.priceInTicks);
  });
});

describe("verifyOrderTx", () => {
  it("pins program, accounts and discriminator to the SDK's", () => {
    expect(PHOENIX_PROGRAM).toBe(PHOENIX_PROGRAM_ID);
    expect(PHOENIX_LOG_AUTHORITY).toBe(PHOENIX_LOG_AUTHORITY_ID);
    expect(PHOENIX_GLOBAL_CONFIG).toBe(PHOENIX_GLOBAL_CONFIG_ID);
    expect([...PLACE_MARKET_ORDER_DISCRIMINATOR]).toEqual([...SDK_PLACE_MARKET_ORDER]);
  });

  it("accepts a real built order and refuses any change to it", () => {
    expect(code(() => verifyOrderTx(good(), E))).toBe("ok");
    const d = () => [...BUILT.data];
    // Truncated and trailing bytes.
    expect(code(() => verifyOrderTx(withData(d().slice(0, -1)), E))).toBe("order-instruction");
    expect(code(() => verifyOrderTx(withData(d().slice(0, 13)), E))).toBe("order-instruction");
    expect(code(() => verifyOrderTx(withData([...d(), 0]), E))).toBe("order-instruction");
    expect(code(() => verifyOrderTx(withData([...PLACE_MARKET_ORDER_DISCRIMINATOR, 2, 0, 0, 0, 0]), E))).toBe(
      "order-instruction",
    );
    // Flipped side, changed lots, changed price bound, no price bound.
    const flipped = d();
    flipped[SIDE_AT] = 0;
    expect(code(() => verifyOrderTx(withData(flipped), E))).toBe("order-params");
    expect(code(() => verifyOrderTx(withData(setU64(d(), LOTS_AT, 2n)), E))).toBe("order-params");
    expect(code(() => verifyOrderTx(withData(setU64(d(), PRICE_AT + 1, 600_000n)), E))).toBe("order-params");
    const noLimit = d();
    noLimit.splice(PRICE_AT, 9, 0);
    expect(code(() => verifyOrderTx(withData(noLimit), E))).toBe("order-params");
    // Same bytes, but the ticket says something else.
    expect(code(() => verifyOrderTx(good(), { ...E, order: { ...ORDER, side: "long" } }))).toBe(
      "order-params",
    );
    expect(code(() => verifyOrderTx(good(), { ...E, order: { ...ORDER, baseLots: "2" } }))).toBe(
      "order-params",
    );
    expect(code(() => verifyOrderTx(good(), { ...E, order: { ...ORDER, priceInTicks: "696499" } }))).toBe(
      "order-params",
    );
    // Changed market account.
    expect(code(() => verifyOrderTx(good(), { ...E, order: { ...ORDER, marketAccount: VICTIM } }))).toBe(
      "order-params",
    );
    // Changed blockhash (expiry).
    expect(code(() => verifyOrderTx(good(), { ...E, recentBlockhash: key(30) }))).toBe("blockhash");
    // Missing or empty: refused, never skipped.
    const { recentBlockhash: _, ...noHash } = E;
    expect(code(() => verifyOrderTx(good(), noHash as typeof E))).toBe("blockhash");
    expect(code(() => verifyOrderTx(good(), { ...E, recentBlockhash: "" }))).toBe("blockhash");
  });

  it("refuses non-default packet fields the ticket does not show", () => {
    const d = () => [...BUILT.data];
    const n = BUILT.data.length;
    const flags = d();
    flags[n - 2] = 128; // reduce-only
    expect(code(() => verifyOrderTx(withData(flags), E))).toBe("order-params");
    const cancel = d();
    cancel[n - 1] = 1;
    expect(code(() => verifyOrderTx(withData(cancel), E))).toBe("order-params");
    const badBool = d();
    badBool[n - 1] = 2;
    expect(code(() => verifyOrderTx(withData(badBool), E))).toBe("order-instruction");
    // lastValidSlot: None → Some(1) (adds 8 bytes).
    const slot = d();
    slot.splice(n - 3, 1, 1, ...new Array(8).fill(0).map((_, i) => (i === 0 ? 1 : 0)));
    expect(code(() => verifyOrderTx(withData(slot), E))).toBe("order-params");
  });

  it("accepts the order shape and reports what it checked", () => {
    const v = verifyOrderTx(good(), E);
    expect(v.programIds).toEqual([COMPUTE_BUDGET_PROGRAM, PHOENIX_PROGRAM]);
    expect(v.feePayer).toBe(PAYER);
    expect(v.recentBlockhash).toBe(BLOCKHASH);
    expect(new Set(v.writable)).toEqual(
      new Set([PAYER, PHOENIX_GLOBAL_CONFIG, TRADER, PERP_MAP, GTI, ATB, ORDERBOOK, SPLINES]),
    );
  });

  it("refuses a wrong fee payer", () => {
    expect(code(() => verifyOrderTx(good(), { ...E, feePayer: OTHER }))).toBe("fee-payer");
    const paidByOther = tx([computeUnitLimitIx(800_000), phoenixIx({ extra: [[OTHER, 3]] })], OTHER);
    expect(code(() => verifyOrderTx(paidByOther, E))).toBe("signers");
  });

  it("refuses a withdraw (or any non-market-order) instruction to Phoenix", () => {
    const withdraw = phoenixIx({ data: [...WITHDRAW_FUNDS_DISCRIMINATOR, 2, 0, 0, 0] });
    expect(code(() => verifyOrderTx(tx([computeUnitLimitIx(800_000), withdraw]), E))).toBe(
      "order-instruction",
    );
    const limitPacket = phoenixIx({ data: [...PLACE_MARKET_ORDER_DISCRIMINATOR, 1, 0] });
    expect(code(() => verifyOrderTx(tx([computeUnitLimitIx(800_000), limitPacket]), E))).toBe(
      "order-instruction",
    );
    const bare = phoenixIx({ data: [...PLACE_MARKET_ORDER_DISCRIMINATOR] });
    expect(code(() => verifyOrderTx(tx([computeUnitLimitIx(800_000), bare]), E))).toBe("order-instruction");
  });

  it("refuses a foreign trader account", () => {
    const foreign = tx([computeUnitLimitIx(800_000), phoenixIx({ trader: FOREIGN_TRADER })]);
    expect(code(() => verifyOrderTx(foreign, E))).toBe("trader-account");
  });

  it("refuses a wrong account layout", () => {
    const short = ix(
      PHOENIX_PROGRAM,
      [
        [PHOENIX_PROGRAM, 0],
        [PHOENIX_LOG_AUTHORITY, 0],
        [PHOENIX_GLOBAL_CONFIG, 1],
        [PAYER, 2],
        [TRADER, 1],
      ],
      ORDER_DATA,
    );
    expect(code(() => verifyOrderTx(tx([computeUnitLimitIx(800_000), short]), E))).toBe("order-instruction");
  });

  it("refuses two Phoenix instructions", () => {
    const two = tx([computeUnitLimitIx(800_000), phoenixIx(), phoenixIx({ trader: FOREIGN_TRADER })]);
    expect(code(() => verifyOrderTx(two, E))).toBe("programs");
  });

  it("refuses an added SPL token transfer or System transfer", () => {
    const spl = ix(
      TOKEN_PROGRAM,
      [
        [TRADER, 1],
        [VICTIM, 1],
        [PAYER, 3],
      ],
      [3, 1, 0, 0, 0, 0, 0, 0, 0],
    );
    expect(code(() => verifyOrderTx(tx([computeUnitLimitIx(800_000), phoenixIx(), spl]), E))).toBe(
      "programs",
    );
    const sol = ix(
      SYSTEM_PROGRAM,
      [
        [PAYER, 3],
        [VICTIM, 1],
      ],
      [2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
    );
    expect(code(() => verifyOrderTx(tx([computeUnitLimitIx(800_000), phoenixIx(), sol]), E))).toBe(
      "programs",
    );
    expect(code(() => verifyOrderTx(tx([phoenixIx(), computeUnitLimitIx(800_000)]), E))).toBe("programs");
    expect(code(() => verifyOrderTx(tx([phoenixIx()]), E))).toBe("programs");
    expect(code(() => verifyOrderTx(good(), { ...E, phoenixProgramId: VICTIM }))).toBe("programs");
  });

  it("refuses a second signer", () => {
    const twoSigners = tx([computeUnitLimitIx(800_000), phoenixIx({ extra: [[OTHER, 2]] })]);
    expect(code(() => verifyOrderTx(twoSigners, E))).toBe("signers");
  });

  it("refuses a compute-budget instruction that is not a plain unit limit", () => {
    const price = ix(COMPUTE_BUDGET_PROGRAM, [], [3, 0x40, 0x42, 0x0f, 0, 0, 0, 0, 0]);
    expect(code(() => verifyOrderTx(tx([price, phoenixIx()]), E))).toBe("compute-budget");
    const withAccount = ix(COMPUTE_BUDGET_PROGRAM, [[VICTIM, 1]], [2, 0, 0, 0, 0]);
    expect(code(() => verifyOrderTx(tx([withAccount, phoenixIx()]), E))).toBe("compute-budget");
  });

  it("refuses writable accounts outside the order's layout", () => {
    const b = bytes(good());
    // Header sits right after the 1 + 64 signature bytes and the 0x80 version prefix.
    const header = 1 + 64 + 1;
    b[header + 2] = (b[header + 2] as number) - 1; // one fewer readonly unsigned: last key becomes writable
    expect(code(() => verifyOrderTx(b64(b), E))).toBe("writable-accounts");
  });

  it("refuses address lookup tables", () => {
    const b = bytes(good());
    const withAlt = new Uint8Array([
      ...b.subarray(0, b.length - 1),
      1,
      ...new Uint8Array(32).fill(9),
      1,
      0,
      0,
    ]);
    expect(code(() => verifyOrderTx(b64(withAlt), E))).toBe("lookup-tables");
  });

  it("refuses non-canonical or over-range compact-u16", () => {
    const b = bytes(good());
    // Signature count 1 written over-long as [0x81, 0x00].
    const overlong = new Uint8Array([0x81, 0x00, ...b.subarray(1)]);
    expect(code(() => verifyOrderTx(b64(overlong), E))).toBe("malformed");
    // Three-byte value above 0xffff.
    const tooBig = new Uint8Array([0xff, 0xff, 0x04, ...b.subarray(1)]);
    expect(code(() => verifyOrderTx(b64(tooBig), E))).toBe("malformed");
  });

  it("refuses legacy, signed, truncated and padded transactions", () => {
    const b = bytes(good());
    const legacy = new Uint8Array([...b.subarray(0, 65), ...b.subarray(66, b.length - 1)]);
    expect(code(() => verifyOrderTx(b64(legacy), E))).toBe("not-v0");
    const signed = b.slice();
    signed[1] = 1;
    expect(code(() => verifyOrderTx(b64(signed), E))).toBe("already-signed");
    expect(code(() => verifyOrderTx(b64(b.subarray(0, b.length - 10)), E))).toBe("malformed");
    expect(code(() => verifyOrderTx(b64(new Uint8Array([...b, 0])), E))).toBe("malformed");
    expect(code(() => verifyOrderTx("%%%", E))).toBe("malformed");
    expect(code(() => verifyOrderTx("", E))).toBe("malformed");
  });
});

import {
  assembleUnsignedTx,
  computeUnitLimitIx,
  PHOENIX_GLOBAL_CONFIG_ID,
  PHOENIX_LOG_AUTHORITY_ID,
  PHOENIX_PROGRAM_ID,
  PLACE_MARKET_ORDER_DISCRIMINATOR as SDK_PLACE_MARKET_ORDER,
  WITHDRAW_FUNDS_DISCRIMINATOR,
} from "@edge-desk/venue-phoenix";
import { describe, expect, it } from "vitest";
import { encodeBase58 } from "./base58.js";
import {
  COMPUTE_BUDGET_PROGRAM,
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
const E = { feePayer: PAYER, traderAccount: TRADER };

type Ix = Parameters<typeof assembleUnsignedTx>[0]["instructions"][number];
const ix = (program: string, accounts: [string, number][], data: number[] = [1, 2, 3]): Ix =>
  ({
    programAddress: program,
    accounts: accounts.map(([address, role]) => ({ address, role })),
    data: new Uint8Array(data),
  }) as unknown as Ix;

const ORDER_DATA = [...PLACE_MARKET_ORDER_DISCRIMINATOR, 2, 0, 1, 2, 3];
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

describe("verifyOrderTx", () => {
  it("pins program, accounts and discriminator to the SDK's", () => {
    expect(PHOENIX_PROGRAM).toBe(PHOENIX_PROGRAM_ID);
    expect(PHOENIX_LOG_AUTHORITY).toBe(PHOENIX_LOG_AUTHORITY_ID);
    expect(PHOENIX_GLOBAL_CONFIG).toBe(PHOENIX_GLOBAL_CONFIG_ID);
    expect([...PLACE_MARKET_ORDER_DISCRIMINATOR]).toEqual([...SDK_PLACE_MARKET_ORDER]);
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

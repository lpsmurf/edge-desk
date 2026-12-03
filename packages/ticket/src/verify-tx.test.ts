import { assembleUnsignedTx, computeUnitLimitIx, PHOENIX_PROGRAM_ID } from "@edge-desk/venue-phoenix";
import { describe, expect, it } from "vitest";
import { encodeBase58 } from "./base58.js";
import { COMPUTE_BUDGET_PROGRAM, PHOENIX_PROGRAM, verifyOrderTx } from "./verify-tx.js";

// Public keys only. Roles: 0 readonly, 1 writable, 2 readonly signer, 3 writable signer.
const PAYER = "BfM8RnuY8ZfCCnhUf6UR1F4BLU2fTVg5vgx7PirCGyu9";
const OTHER = "BdHBxJjFrR8Ra6wQfp3P5VyinXm7u2EcJ1CRwtN38BBA";
const MARKET = encodeBase58(new Uint8Array(32).fill(5));
const TRADER = encodeBase58(new Uint8Array(32).fill(6));
const ORACLE = encodeBase58(new Uint8Array(32).fill(7));
const VICTIM = encodeBase58(new Uint8Array(32).fill(8));
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const BLOCKHASH = "CLPcwsm7PBJrhbNjsuHKZeNw9zC6XCYXSDeTLhCiEjmF";

type Ix = Parameters<typeof assembleUnsignedTx>[0]["instructions"][number];
const ix = (program: string, accounts: [string, number][], data = [1, 2, 3]): Ix =>
  ({
    programAddress: program,
    accounts: accounts.map(([address, role]) => ({ address, role })),
    data: new Uint8Array(data),
  }) as unknown as Ix;

const phoenixIx = (extra: [string, number][] = []) =>
  ix(PHOENIX_PROGRAM, [[PAYER, 3], [TRADER, 1], [MARKET, 1], [ORACLE, 0], ...extra]);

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
  it("pins the Phoenix program id to the SDK's", () => {
    expect(PHOENIX_PROGRAM).toBe(PHOENIX_PROGRAM_ID);
  });

  it("accepts the order shape and reports what it checked", () => {
    const v = verifyOrderTx(good(), { feePayer: PAYER });
    expect(v.programIds).toEqual([COMPUTE_BUDGET_PROGRAM, PHOENIX_PROGRAM]);
    expect(v.feePayer).toBe(PAYER);
    expect(v.recentBlockhash).toBe(BLOCKHASH);
    expect(new Set(v.writable)).toEqual(new Set([PAYER, TRADER, MARKET]));
  });

  it("refuses a wrong fee payer", () => {
    expect(code(() => verifyOrderTx(good(), { feePayer: OTHER }))).toBe("fee-payer");
    const paidByOther = tx([computeUnitLimitIx(800_000), phoenixIx([[OTHER, 3]])], OTHER);
    expect(code(() => verifyOrderTx(paidByOther, { feePayer: PAYER }))).toBe("signers");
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
    expect(
      code(() => verifyOrderTx(tx([computeUnitLimitIx(800_000), phoenixIx(), spl]), { feePayer: PAYER })),
    ).toBe("programs");
    const sol = ix(
      SYSTEM_PROGRAM,
      [
        [PAYER, 3],
        [VICTIM, 1],
      ],
      [2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
    );
    expect(
      code(() => verifyOrderTx(tx([computeUnitLimitIx(800_000), phoenixIx(), sol]), { feePayer: PAYER })),
    ).toBe("programs");
    // Reordered or missing compute budget, or a different "Phoenix" program.
    expect(
      code(() => verifyOrderTx(tx([phoenixIx(), computeUnitLimitIx(800_000)]), { feePayer: PAYER })),
    ).toBe("programs");
    expect(code(() => verifyOrderTx(tx([phoenixIx()]), { feePayer: PAYER }))).toBe("programs");
    expect(code(() => verifyOrderTx(good(), { feePayer: PAYER, phoenixProgramId: MARKET }))).toBe("programs");
  });

  it("refuses a second signer", () => {
    const twoSigners = tx([computeUnitLimitIx(800_000), phoenixIx([[OTHER, 2]])]);
    expect(code(() => verifyOrderTx(twoSigners, { feePayer: PAYER }))).toBe("signers");
  });

  it("refuses a compute-budget instruction that is not a plain unit limit", () => {
    const price = ix(COMPUTE_BUDGET_PROGRAM, [], [3, 0x40, 0x42, 0x0f, 0, 0, 0, 0, 0]);
    expect(code(() => verifyOrderTx(tx([price, phoenixIx()]), { feePayer: PAYER }))).toBe("compute-budget");
    const withAccount = ix(COMPUTE_BUDGET_PROGRAM, [[VICTIM, 1]], [2, 0, 0, 0, 0]);
    expect(code(() => verifyOrderTx(tx([withAccount, phoenixIx()]), { feePayer: PAYER }))).toBe(
      "compute-budget",
    );
  });

  it("refuses writable accounts the Phoenix instruction does not list", () => {
    const b = bytes(good());
    // Header sits right after the 1 + 64 signature bytes and the 0x80 version prefix.
    const header = 1 + 64 + 1;
    b[header + 2] = (b[header + 2] as number) - 1; // one fewer readonly unsigned: last key becomes writable
    expect(code(() => verifyOrderTx(b64(b), { feePayer: PAYER }))).toBe("writable-accounts");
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
    expect(code(() => verifyOrderTx(b64(withAlt), { feePayer: PAYER }))).toBe("lookup-tables");
  });

  it("refuses legacy, signed, truncated and padded transactions", () => {
    const b = bytes(good());
    const legacy = new Uint8Array([...b.subarray(0, 65), ...b.subarray(66, b.length - 1)]);
    expect(code(() => verifyOrderTx(b64(legacy), { feePayer: PAYER }))).toBe("not-v0");
    const signed = b.slice();
    signed[1] = 1;
    expect(code(() => verifyOrderTx(b64(signed), { feePayer: PAYER }))).toBe("already-signed");
    expect(code(() => verifyOrderTx(b64(b.subarray(0, b.length - 10)), { feePayer: PAYER }))).toBe(
      "malformed",
    );
    expect(code(() => verifyOrderTx(b64(new Uint8Array([...b, 0])), { feePayer: PAYER }))).toBe("malformed");
    expect(code(() => verifyOrderTx("%%%", { feePayer: PAYER }))).toBe("malformed");
    expect(code(() => verifyOrderTx("", { feePayer: PAYER }))).toBe("malformed");
  });
});

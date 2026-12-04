import { describe, expect, it } from "vitest";
import { txStatus } from "./tx-status";

const SIG = "5".repeat(88);
const HASH = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM";

describe("tx-status", () => {
  it("reads the block height before looking up the signature", async () => {
    const order: string[] = [];
    const r = await txStatus(
      SIG,
      {
        blockHeight: async () => {
          order.push("height");
          return 500;
        },
        confirmedBlockHeight: async () => {
          order.push("confirmed-height");
          return 530;
        },
        lookup: async () => {
          order.push("lookup");
          return { found: false, status: "pending" };
        },
        blockhashValid: async () => {
          order.push("blockhash");
          return false;
        },
        now: () => 0,
      },
      HASH,
    );
    expect(order).toEqual(["height", "confirmed-height", "blockhash", "lookup"]);
    expect(r).toEqual({
      ok: true,
      body: {
        status: "pending",
        found: false,
        blockHeight: 500,
        confirmedBlockHeight: 530,
        blockhashValid: false,
        source: "solana-rpc",
        checkedAt: new Date(0).toISOString(),
      },
    });
  });

  it("returns only the block height without a signature, and refuses a bad one", async () => {
    const deps = {
      blockHeight: async () => 7,
      confirmedBlockHeight: async () => 9,
      lookup: async () => {
        throw new Error("not called");
      },
      blockhashValid: async () => true,
    };
    const r = await txStatus(null, deps);
    expect(r.ok && r.body).toMatchObject({
      status: null,
      found: null,
      blockHeight: 7,
      confirmedBlockHeight: 9,
      blockhashValid: null,
    });
    const h = await txStatus(null, deps, HASH);
    expect(h.ok && h.body).toMatchObject({ blockhashValid: true });
    expect(await txStatus("not-a-sig", deps)).toEqual({ ok: false, status: 400 });
    expect(await txStatus(null, deps, "0x-not-base58")).toEqual({ ok: false, status: 400 });
  });
});

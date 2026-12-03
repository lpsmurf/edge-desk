import { describe, expect, it } from "vitest";
import { txStatus } from "./tx-status";

const SIG = "5".repeat(88);

describe("tx-status", () => {
  it("reads the block height before looking up the signature", async () => {
    const order: string[] = [];
    const r = await txStatus(SIG, {
      blockHeight: async () => {
        order.push("height");
        return 500;
      },
      lookup: async () => {
        order.push("lookup");
        return { found: false, status: "pending" };
      },
      now: () => 0,
    });
    expect(order).toEqual(["height", "lookup"]);
    expect(r).toEqual({
      ok: true,
      body: {
        status: "pending",
        found: false,
        blockHeight: 500,
        source: "solana-rpc",
        checkedAt: new Date(0).toISOString(),
      },
    });
  });

  it("returns only the block height without a signature, and refuses a bad one", async () => {
    const deps = {
      blockHeight: async () => 7,
      lookup: async () => {
        throw new Error("not called");
      },
    };
    const r = await txStatus(null, deps);
    expect(r.ok && r.body).toMatchObject({ status: null, found: null, blockHeight: 7 });
    expect(await txStatus("not-a-sig", deps)).toEqual({ ok: false, status: 400 });
  });
});

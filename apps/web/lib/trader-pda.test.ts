import { traderAccountFor } from "@edge-desk/venue-phoenix";
import { describe, expect, it } from "vitest";
import { deriveTraderAccount } from "./trader-pda";

describe("deriveTraderAccount", () => {
  it("matches the Rise SDK derivation", async () => {
    for (const a of [
      "BdHBxJjFrR8Ra6wQfp3P5VyinXm7u2EcJ1CRwtN38BBA",
      "BfM8RnuY8ZfCCnhUf6UR1F4BLU2fTVg5vgx7PirCGyu9",
    ]) {
      expect(await deriveTraderAccount(a)).toBe(await traderAccountFor(a));
    }
    expect(await deriveTraderAccount("BdHBxJjFrR8Ra6wQfp3P5VyinXm7u2EcJ1CRwtN38BBA")).toBe(
      "CrhWhzxEohhjooVdd8G9ZQnyWg9Kpuo2fmqWHhtZvEq2",
    );
  });
});

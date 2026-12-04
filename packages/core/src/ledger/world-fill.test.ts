import { describe, expect, it } from "vitest";
import { parseLedger, validateLedgerEvent, type WorldFillEvent } from "./events.js";

const fill: WorldFillEvent = {
  v: 1,
  type: "world-fill",
  ts: "2026-12-03T16:10:00.000Z",
  source: "world",
  ticketId: "wt_0123456789abcdef",
  evaluationId: "ev_0123456789abcdef",
  marketTicker: "WXBTC60M-26DEC031600-60",
  side: "no",
  mint: "9rXiXP7tyoCGRwU5bpRXur5LQNvqzJyvbV7PSqVvRxUt",
  sizeAtomicUsdc: "5000000",
  filledContracts: 8,
  avgPrice: 0.5768,
  flags: [],
  payboxRequestId: "req_abc-123",
};

describe("world-fill ledger event", () => {
  it("round-trips through parseLedger", () => {
    const { events, skipped } = parseLedger(`${JSON.stringify(fill)}\n`);
    expect(skipped).toEqual([]);
    expect(events).toEqual([fill]);
    expect(validateLedgerEvent(fill)).toEqual(fill);
  });

  it("accepts a signature instead of a request id, and the expiry flag", () => {
    const { payboxRequestId: _r, ...rest } = fill;
    const e = { ...rest, txSignature: "5".repeat(87), flags: ["approved-after-expiry"] };
    expect(typeof validateLedgerEvent(e)).toBe("object");
  });

  it.each([
    [{ filledContracts: 0 }, /filledContracts/],
    [{ avgPrice: 1.2 }, /avgPrice/],
    [{ avgPrice: 0 }, /avgPrice/],
    [{ side: "maybe" }, /side/],
    [{ sizeAtomicUsdc: "5.5" }, /sizeAtomicUsdc/],
    [{ mint: "not-a-mint" }, /mint/],
    [{ flags: ["whatever"] }, /flag/],
    [{ flags: "approved-after-expiry" }, /flags/],
    [{ payboxRequestId: "has space" }, /payboxRequestId/],
    [{ payboxRequestId: "x".repeat(129) }, /payboxRequestId/],
    [{ txSignature: "0".repeat(70) }, /txSignature/],
    [{ txSignature: "5".repeat(40) }, /txSignature/],
    [{ payboxRequestId: undefined }, /needs payboxRequestId or txSignature/],
    [{ ticketId: 5 }, /ticketId/],
  ])("rejects %j", (over, reason) => {
    const r = validateLedgerEvent({ ...fill, ...over });
    expect(typeof r).toBe("string");
    expect(r).toMatch(reason);
  });
});

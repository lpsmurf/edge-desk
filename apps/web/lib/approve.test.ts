import { createTicket, type Ticket, type TicketEvent, transition } from "@edge-desk/ticket";
import { describe, expect, it } from "vitest";
import {
  approveAction,
  canAskWallet,
  clientQuoteTimes,
  lateBySec,
  nextPollDelay,
  sameRequest,
} from "./approve";

const T0 = Date.parse("2026-12-03T00:00:00Z");
const request = { symbol: "SOL", side: "short" as const, baseUnits: 0.01, maxSlippageBps: 50 };
const summary = { builtAt: new Date(T0).toISOString(), expiresAt: new Date(T0 + 30_000).toISOString() };
const quote = {
  txBase64: "AQAB",
  notionalUsd: 0.7,
  maxSlippageBps: 50,
  builtAtMs: T0,
  expiresAtMs: T0 + 30_000,
};

function at(...events: TicketEvent[]): Ticket {
  let t = createTicket({ id: "t", origin: "manual", dataMode: "live", request, nowMs: T0 });
  for (const e of events) t = transition(t, e, T0 + 1000);
  return t;
}
const base = { summary, formMatches: true, hasAccount: true, busy: false, nowMs: T0 + 1000 };
const Q: TicketEvent = { type: "quote", quote };

describe("approveAction: never sign an unseen order", () => {
  it("signs only a fresh, simulated ticket", () => {
    expect(approveAction({ ...base, ticket: at(Q, { type: "simulated" }) })).toEqual({ kind: "sign" });
  });
  it("a quoted ticket (e.g. back from a rejection) is re-quoted, not signed", () => {
    expect(approveAction({ ...base, ticket: at(Q) }).kind).toBe("requote");
    const reopened = at(
      Q,
      { type: "simulated" },
      { type: "request-signature" },
      { type: "reject" },
      { type: "reopen" },
    );
    expect(reopened.state).toBe("quoted");
    expect(approveAction({ ...base, ticket: reopened }).kind).toBe("requote");
  });
  it("a stale simulated ticket is re-quoted, by the client deadline or by assertTicketFresh", () => {
    const sim = at(Q, { type: "simulated" });
    expect(approveAction({ ...base, ticket: sim, nowMs: T0 + 30_000 }).kind).toBe("requote");
    const serverExpired = { ...summary, expiresAt: new Date(T0 + 500).toISOString() };
    expect(approveAction({ ...base, ticket: sim, summary: serverExpired }).kind).toBe("requote");
  });
  it("expired and failed tickets are re-quoted first", () => {
    let t = at(Q);
    t = transition(t, { type: "expire" }, T0 + 31_000);
    expect(approveAction({ ...base, ticket: t, nowMs: T0 + 31_000 }).kind).toBe("requote");
    const f = at(Q, { type: "fail", failure: { code: "x", message: "y" } });
    expect(approveAction({ ...base, ticket: f }).kind).toBe("requote");
  });
  it("is disabled when the form differs, without a wallet, while busy or in flight", () => {
    const sim = at(Q, { type: "simulated" });
    expect(approveAction({ ...base, ticket: sim, formMatches: false })).toMatchObject({ kind: "disabled" });
    expect(approveAction({ ...base, ticket: sim, hasAccount: false }).kind).toBe("disabled");
    expect(approveAction({ ...base, ticket: sim, busy: true }).kind).toBe("disabled");
    expect(
      approveAction({ ...base, ticket: at(Q, { type: "simulated" }, { type: "request-signature" }) }).kind,
    ).toBe("disabled");
    expect(approveAction({ ...base, ticket: null }).kind).toBe("disabled");
  });
  it("holds an unknown outcome for 90 s", () => {
    const u = at(Q, { type: "simulated" }, { type: "request-signature" }, { type: "unknown", reason: "x" });
    const a = approveAction({ ...base, ticket: u, nowMs: T0 + 1000 });
    expect(a).toMatchObject({ kind: "disabled", why: expect.stringMatching(/may have been sent.*90s/) });
  });
  it("sameRequest compares every field", () => {
    expect(sameRequest(request, { ...request })).toBe(true);
    expect(sameRequest(request, { ...request, baseUnits: 0.02 })).toBe(false);
    expect(sameRequest(request, { ...request, side: "long" })).toBe(false);
  });
});

describe("client deadline", () => {
  it("is receive time plus the server TTL, whatever the server clock says", () => {
    const skewed = { builtAt: "2030-01-01T00:00:00.000Z", expiresAt: "2030-01-01T00:00:30.000Z" };
    expect(clientQuoteTimes(skewed, 5_000)).toEqual({ builtAtMs: 5_000, expiresAtMs: 35_000 });
  });
  it("lateBySec reports how far past the deadline the wallet answered", () => {
    expect(lateBySec({ expiresAtMs: 10_000 }, 9_000)).toBe(0);
    expect(lateBySec({ expiresAtMs: 10_000 }, 14_200)).toBe(5);
  });
});

describe("confirmation polling", () => {
  it("backs off on fetch errors and resets after an answer", () => {
    expect(nextPollDelay(3_000, false)).toBe(6_000);
    expect(nextPollDelay(6_000, false)).toBe(12_000);
    expect(nextPollDelay(12_000, false)).toBe(15_000);
    expect(nextPollDelay(15_000, true)).toBe(3_000);
  });
  it("a failed status settles an unknown ticket and lifts the re-quote hold", () => {
    const u = at(Q, { type: "simulated" }, { type: "request-signature" }, { type: "unknown", reason: "x" });
    const f = transition(u, { type: "fail", failure: { code: "tx-failed", message: "x" } }, T0 + 2000);
    expect(f.state).toBe("failed");
    expect(f.unknownAtMs).toBeNull();
    expect(approveAction({ ...base, ticket: f, nowMs: T0 + 2000 }).kind).toBe("requote");
  });
});

describe("canAskWallet (final gate before the wallet, audit run-2)", () => {
  // Mark at 0 s, built at 8 s, received at 10 s: server expiry 30 s (mark + TTL), client deadline 32 s.
  const summary = { expiresAt: new Date(30_000).toISOString() };
  const quote = { expiresAtMs: 32_000 };

  it("allows signing while both deadlines hold", () => {
    expect(canAskWallet(summary, quote, 29_999)).toBe(true);
  });

  it("refuses once the server's absolute expiry passed, even inside the client deadline", () => {
    // e.g. clicked at 29 s, block-height read finished at 31 s
    expect(canAskWallet(summary, quote, 30_000)).toBe(false);
    expect(canAskWallet(summary, quote, 31_000)).toBe(false);
  });

  it("refuses past the client deadline, without a quote, or with a malformed expiry", () => {
    expect(canAskWallet({ expiresAt: new Date(60_000).toISOString() }, quote, 32_000)).toBe(false);
    expect(canAskWallet(summary, undefined, 1_000)).toBe(false);
    expect(canAskWallet({ expiresAt: "garbage" }, quote, 1_000)).toBe(false);
  });
});

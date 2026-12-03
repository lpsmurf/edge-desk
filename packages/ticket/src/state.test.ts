import { describe, expect, it } from "vitest";
import {
  canTransition,
  checkQuoteLimits,
  createTicket,
  DEFAULT_TICKET_LIMITS,
  requoteHoldMs,
  secondsLeft,
  TICKET_STATES,
  type Ticket,
  TicketError,
  type TicketEvent,
  type TicketQuote,
  type TicketState,
  TRANSITIONS,
  transition,
} from "./state.js";

const T0 = 1_000_000;
const NOW = T0 + 1_000;
const AFTER = T0 + 31_000;

const request = { symbol: "SOL", side: "short" as const, baseUnits: 0.01, maxSlippageBps: 50 };
const quote = (over: Partial<TicketQuote> = {}): TicketQuote => ({
  txBase64: "AQAB",
  notionalUsd: 0.7,
  maxSlippageBps: 50,
  builtAtMs: T0,
  expiresAtMs: T0 + 30_000,
  ...over,
});

const draft = (dataMode: "live" | "fixture" = "live"): Ticket =>
  createTicket({ id: "t1", origin: "manual", dataMode, request, nowMs: T0 });

/** A live ticket in `state`, reached only through legal transitions. */
function at(state: TicketState): Ticket {
  const q = transition(draft(), { type: "quote", quote: quote() }, NOW);
  const s = transition(q, { type: "simulated" }, NOW);
  const a = transition(s, { type: "request-signature" }, NOW);
  const sent = transition(a, { type: "sent", signature: "sig" }, NOW);
  switch (state) {
    case "draft":
      return draft();
    case "quoted":
      return q;
    case "simulated":
      return s;
    case "awaiting-signature":
      return a;
    case "sent":
      return sent;
    case "confirmed":
      return transition(sent, { type: "confirmed" }, NOW);
    case "failed":
      return transition(q, { type: "fail", failure: { code: "simulation-failed", message: "x" } }, NOW);
    case "expired":
      return transition(q, { type: "expire" }, AFTER);
    case "rejected":
      return transition(a, { type: "reject" }, NOW);
    case "unknown":
      return transition(a, { type: "unknown", reason: "wallet error" }, NOW);
  }
}

const EVENTS: { event: TicketEvent; to: TicketState }[] = [
  { event: { type: "edit", request: { ...request, baseUnits: 0.02 } }, to: "draft" },
  { event: { type: "quote", quote: quote() }, to: "quoted" },
  { event: { type: "simulated" }, to: "simulated" },
  { event: { type: "request-signature" }, to: "awaiting-signature" },
  { event: { type: "sent", signature: "sig" }, to: "sent" },
  { event: { type: "confirmed" }, to: "confirmed" },
  { event: { type: "fail", failure: { code: "rpc-error", message: "down" } }, to: "failed" },
  { event: { type: "reject" }, to: "rejected" },
  { event: { type: "unknown", reason: "wallet error" }, to: "unknown" },
];

describe("ticket state machine: every state × event", () => {
  for (const from of TICKET_STATES) {
    for (const { event, to } of EVENTS) {
      const legal = canTransition(from, to);
      it(`${from} --${event.type}--> ${legal ? to : "throws"}`, () => {
        const before = at(from);
        if (legal && from === "unknown" && (to === "quoted" || to === "draft")) {
          // Legal edge, but held for 90 s after an unknown outcome (tested below).
          expect(() => transition(before, event, NOW)).toThrow(
            expect.objectContaining({ code: "unknown-outcome" }),
          );
        } else if (legal) {
          const after = transition(before, event, NOW);
          expect(after.state).toBe(to);
          expect(before.state).toBe(from); // input not mutated
        } else {
          expect(() => transition(before, event, NOW)).toThrow(
            expect.objectContaining({ code: "illegal-transition" }),
          );
        }
      });
    }
  }

  it("the transition table only names known states and confirmed is terminal", () => {
    for (const s of TICKET_STATES) for (const t of TRANSITIONS[s]) expect(TICKET_STATES).toContain(t);
    expect(TRANSITIONS.confirmed).toEqual([]);
    expect(TRANSITIONS["awaiting-signature"]).not.toContain("expired");
  });
});

describe("expiry", () => {
  for (const from of ["quoted", "simulated", "rejected"] as const) {
    it(`${from} → expired once the quote is past expiresAt`, () => {
      expect(transition(at(from), { type: "expire" }, AFTER).state).toBe("expired");
    });
    it(`${from} cannot expire while the quote is fresh`, () => {
      expect(() => transition(at(from), { type: "expire" }, NOW)).toThrow(TicketError);
    });
  }
  for (const from of ["draft", "awaiting-signature", "sent", "confirmed", "failed", "expired"] as const) {
    it(`${from} cannot expire`, () => {
      expect(() => transition(at(from), { type: "expire" }, AFTER)).toThrow(
        expect.objectContaining({ code: "illegal-transition" }),
      );
    });
  }

  it("a stale quote cannot be simulated or sent to the wallet", () => {
    expect(() => transition(at("quoted"), { type: "simulated" }, AFTER)).toThrow(
      expect.objectContaining({ code: "ticket-expired" }),
    );
    expect(() => transition(at("simulated"), { type: "request-signature" }, AFTER)).toThrow(
      expect.objectContaining({ code: "ticket-expired" }),
    );
    expect(() => transition(at("simulated"), { type: "request-signature" }, T0 + 30_000)).toThrow(
      expect.objectContaining({ code: "ticket-expired" }),
    );
  });

  it("an already-expired quote is refused", () => {
    expect(() => transition(draft(), { type: "quote", quote: quote() }, AFTER)).toThrow(
      expect.objectContaining({ code: "ticket-expired" }),
    );
  });

  it("expired → quoted on a re-quote, which replaces the transaction", () => {
    const next = transition(
      at("expired"),
      { type: "quote", quote: quote({ txBase64: "BBBB", builtAtMs: AFTER, expiresAtMs: AFTER + 30_000 }) },
      AFTER,
    );
    expect(next.state).toBe("quoted");
    expect(next.quote?.txBase64).toBe("BBBB");
  });

  it("secondsLeft counts down and stops at 0", () => {
    expect(secondsLeft(at("quoted"), NOW)).toBe(29);
    expect(secondsLeft(at("quoted"), AFTER)).toBe(0);
    expect(secondsLeft(draft(), NOW)).toBe(0);
  });
});

describe("rejected", () => {
  it("records the rejection and nothing is sent", () => {
    const r = at("rejected");
    expect(r.signature).toBeNull();
    expect(r.failure?.code).toBe("rejected");
  });
  it("reopen returns to quoted while the quote is fresh", () => {
    const back = transition(at("rejected"), { type: "reopen" }, NOW);
    expect(back.state).toBe("quoted");
    expect(back.failure).toBeNull();
  });
  it("reopen goes to expired once the quote is stale", () => {
    expect(transition(at("rejected"), { type: "reopen" }, AFTER).state).toBe("expired");
  });
  it("reopen is only for rejected tickets", () => {
    for (const s of TICKET_STATES.filter((x) => x !== "rejected")) {
      expect(() => transition(at(s), { type: "reopen" }, NOW)).toThrow(
        expect.objectContaining({ code: "illegal-transition" }),
      );
    }
  });
});

describe("fixture tickets never leave draft", () => {
  it("cannot be quoted, failed or anything else", () => {
    const f = draft("fixture");
    for (const { event, to } of EVENTS.filter((e) => e.to !== "draft")) {
      expect(() => transition(f, event, NOW), to).toThrow(
        expect.objectContaining({ code: "fixture-ticket" }),
      );
    }
  });
  it("can still be edited (stays draft)", () => {
    const f = transition(draft("fixture"), EVENTS[0]?.event as TicketEvent, NOW);
    expect(f.state).toBe("draft");
    expect(f.request.baseUnits).toBe(0.02);
  });
});

describe("limits", () => {
  it("defaults are $100, 50 bps, 30 s", () => {
    expect(DEFAULT_TICKET_LIMITS).toEqual({ maxNotionalUsd: 100, maxSlippageBps: 50, ttlMs: 30_000 });
  });
  it("refuses an over-limit request at creation and on edit", () => {
    expect(() =>
      createTicket({
        id: "x",
        origin: "manual",
        dataMode: "live",
        request: { ...request, maxSlippageBps: 51 },
        nowMs: T0,
      }),
    ).toThrow(expect.objectContaining({ code: "over-limit" }));
    expect(() =>
      transition(draft(), { type: "edit", request: { ...request, maxSlippageBps: 80 } }, NOW),
    ).toThrow(expect.objectContaining({ code: "over-limit" }));
  });
  it("refuses malformed requests", () => {
    for (const bad of [
      { ...request, symbol: "sol" },
      { ...request, side: "up" as never },
      { ...request, baseUnits: 0 },
      { ...request, baseUnits: Number.NaN },
      { ...request, maxSlippageBps: 0 },
      { ...request, maxSlippageBps: 1.5 },
    ]) {
      expect(() =>
        createTicket({ id: "x", origin: "manual", dataMode: "live", request: bad, nowMs: T0 }),
      ).toThrow(expect.objectContaining({ code: "invalid-input" }));
    }
  });
  it("refuses an over-limit quote and keeps the ticket unchanged", () => {
    const d = draft();
    for (const q of [
      quote({ notionalUsd: 100.01 }),
      quote({ maxSlippageBps: 51 }),
      quote({ expiresAtMs: T0 + 30_001 }),
      quote({ expiresAtMs: T0 }),
    ]) {
      expect(() => transition(d, { type: "quote", quote: q }, NOW)).toThrow(
        expect.objectContaining({ code: "over-limit" }),
      );
    }
    expect(d.state).toBe("draft");
  });
  it("refuses a quote looser than the ticket's own slippage", () => {
    const tight = createTicket({
      id: "x",
      origin: "manual",
      dataMode: "live",
      request: { ...request, maxSlippageBps: 20 },
      nowMs: T0,
    });
    expect(() => transition(tight, { type: "quote", quote: quote({ maxSlippageBps: 30 }) }, NOW)).toThrow(
      expect.objectContaining({ code: "over-limit" }),
    );
  });
  it("refuses a quote without a transaction", () => {
    expect(() => transition(draft(), { type: "quote", quote: quote({ txBase64: "" }) }, NOW)).toThrow(
      expect.objectContaining({ code: "invalid-input" }),
    );
  });
  it("checkQuoteLimits passes at the limit and names the failure above it", () => {
    expect(checkQuoteLimits(quote({ notionalUsd: 100 }), DEFAULT_TICKET_LIMITS)).toBeNull();
    expect(checkQuoteLimits(quote({ notionalUsd: 150 }), DEFAULT_TICKET_LIMITS)?.code).toBe("over-limit");
  });
  it("refuses bad limits", () => {
    expect(() =>
      createTicket({
        id: "x",
        origin: "manual",
        dataMode: "live",
        request,
        limits: { maxNotionalUsd: 0, maxSlippageBps: 50, ttlMs: 30_000 },
        nowMs: T0,
      }),
    ).toThrow(expect.objectContaining({ code: "invalid-input" }));
  });
  it("sent needs a signature", () => {
    expect(() => transition(at("awaiting-signature"), { type: "sent", signature: "" }, NOW)).toThrow(
      expect.objectContaining({ code: "invalid-input" }),
    );
    expect(at("sent").signature).toBe("sig");
  });
  it("edit clears the quote", () => {
    const e = transition(at("failed"), EVENTS[0]?.event as TicketEvent, NOW);
    expect(e.quote).toBeNull();
    expect(e.failure).toBeNull();
  });
});

describe("unknown outcome", () => {
  it("a wallet error that is not a rejection, or a send that never confirms, becomes unknown", () => {
    const u = at("unknown");
    expect(u.state).toBe("unknown");
    expect(u.unknownAtMs).toBe(NOW);
    expect(u.failure?.message).toMatch(/may have been sent/);
    expect(transition(at("sent"), { type: "unknown", reason: "no confirmation" }, NOW).signature).toBe("sig");
  });
  it("blocks re-quote and edit for 90 s, then allows them", () => {
    const u = at("unknown");
    const fresh = quote({ builtAtMs: NOW + 90_000, expiresAtMs: NOW + 120_000 });
    expect(requoteHoldMs(u, NOW + 89_999)).toBe(1);
    expect(() => transition(u, { type: "quote", quote: fresh }, NOW + 89_999)).toThrow(
      expect.objectContaining({ code: "unknown-outcome" }),
    );
    const q = transition(u, { type: "quote", quote: fresh }, NOW + 90_000);
    expect(q.state).toBe("quoted");
    expect(q.unknownAtMs).toBeNull();
    expect(requoteHoldMs(q, NOW + 90_000)).toBe(0);
    expect(transition(u, EVENTS[0]?.event as TicketEvent, NOW + 90_000).state).toBe("draft");
  });
  it("a late status can still settle it", () => {
    expect(transition(at("unknown"), { type: "confirmed" }, NOW).state).toBe("confirmed");
    expect(
      transition(at("unknown"), { type: "fail", failure: { code: "tx-failed", message: "x" } }, NOW).state,
    ).toBe("failed");
  });
});

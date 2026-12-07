/**
 * Ticket state machine (spec 004, FR-004/FR-005). Pure: no network, wallet, env or clock access;
 * callers pass `nowMs`. Every change goes through {@link transition}, which throws on an illegal
 * move, so a ticket can only reach the wallet from "simulated" with a fresh, in-limit quote.
 *
 *   draft → quoted → simulated → awaiting-signature → sent → confirmed
 *                                          ↘ rejected   ↘ failed
 *   quoted/simulated → expired; failed/expired/rejected → quoted (re-quote) or draft (edit).
 *   A wallet error that is not a rejection, or a send that never confirms, → unknown: the order
 *   may be on-chain, so re-quoting is blocked for {@link UNKNOWN_HOLD_MS}.
 *
 * Fixture-sourced tickets can never leave draft (constitution II, spec US3).
 */

export const TICKET_STATES = [
  "draft",
  "quoted",
  "simulated",
  "awaiting-signature",
  "sent",
  "confirmed",
  "failed",
  "expired",
  "rejected",
  "unknown",
] as const;
export type TicketState = (typeof TICKET_STATES)[number];

/** Allowed moves. `confirmed` is terminal; nothing leaves `awaiting-signature` but the wallet's answer. */
export const TRANSITIONS: Readonly<Record<TicketState, readonly TicketState[]>> = {
  draft: ["draft", "quoted", "failed"],
  quoted: ["draft", "quoted", "simulated", "failed", "expired"],
  simulated: ["draft", "quoted", "awaiting-signature", "failed", "expired"],
  "awaiting-signature": ["sent", "failed", "rejected", "unknown"],
  sent: ["confirmed", "failed", "unknown"],
  confirmed: [],
  failed: ["draft", "quoted"],
  expired: ["draft", "quoted"],
  rejected: ["draft", "quoted", "expired"],
  unknown: ["confirmed", "failed", "quoted", "draft"],
};

/** After an unknown outcome, no re-quote or edit for this long: the first order may still land. */
export const UNKNOWN_HOLD_MS = 90_000;

export const canTransition = (from: TicketState, to: TicketState): boolean => TRANSITIONS[from].includes(to);

export interface TicketLimits {
  /** Largest order notional accepted, USD. */
  maxNotionalUsd: number;
  /** Largest price move against the trader accepted, bps. */
  maxSlippageBps: number;
  /** How long a built transaction may be signed after it was built, ms. */
  ttlMs: number;
}

/** Demo limits (FR-004): $100 notional, 50 bps slippage, 30 s expiry. */
/** Hard ceiling on any ticket's notional: settings may lower the limit, never raise it. */
export const HARD_MAX_NOTIONAL_USD = 100;

export const DEFAULT_TICKET_LIMITS: Readonly<TicketLimits> = {
  maxNotionalUsd: HARD_MAX_NOTIONAL_USD,
  maxSlippageBps: 50,
  ttlMs: 30_000,
};

export type TicketOrigin = "hedge" | "manual" | "copy-trade";
export type TicketSide = "long" | "short";

export interface TicketRequest {
  symbol: string;
  side: TicketSide;
  /** Order size in base units (e.g. SOL). */
  baseUnits: number;
  maxSlippageBps: number;
}

/** A built, unsigned transaction and the numbers it was checked against. */
export interface TicketQuote {
  /** Unsigned transaction, wire format, base64. */
  txBase64: string;
  notionalUsd: number;
  maxSlippageBps: number;
  builtAtMs: number;
  expiresAtMs: number;
}

export interface TicketFailure {
  code: string;
  message: string;
}

export interface Ticket {
  id: string;
  origin: TicketOrigin;
  /** "fixture" tickets come from hand-built data and never leave draft. */
  dataMode: "live" | "fixture";
  state: TicketState;
  limits: TicketLimits;
  request: TicketRequest;
  quote: TicketQuote | null;
  /** Transaction signature once the wallet has sent it. */
  signature: string | null;
  failure: TicketFailure | null;
  /** When the ticket entered "unknown"; null otherwise. */
  unknownAtMs: number | null;
  updatedAtMs: number;
}

export type TicketEvent =
  | { type: "edit"; request: TicketRequest }
  | { type: "quote"; quote: TicketQuote }
  | { type: "simulated" }
  | { type: "request-signature" }
  | { type: "sent"; signature: string }
  | { type: "confirmed" }
  | { type: "fail"; failure: TicketFailure }
  | { type: "reject" }
  | { type: "unknown"; reason: string }
  | { type: "expire" }
  | { type: "reopen" };

export type TicketErrorCode =
  | "illegal-transition"
  | "fixture-ticket"
  | "over-limit"
  | "ticket-expired"
  | "invalid-input"
  | "unknown-outcome";

export class TicketError extends Error {
  readonly code: TicketErrorCode;
  constructor(code: TicketErrorCode, message: string) {
    super(message);
    this.name = "TicketError";
    this.code = code;
  }
}

const finitePositive = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;

function checkLimitsShape(limits: TicketLimits): void {
  if (
    !finitePositive(limits.maxNotionalUsd) ||
    !Number.isInteger(limits.maxSlippageBps) ||
    limits.maxSlippageBps < 1 ||
    limits.maxSlippageBps > 5000 ||
    !finitePositive(limits.ttlMs)
  ) {
    throw new TicketError("invalid-input", "ticket limits must be positive (slippage 1–5000 bps)");
  }
}

/** Throws "invalid-input" or "over-limit" unless the request fits the limits. */
export function checkRequest(request: TicketRequest, limits: TicketLimits): void {
  if (typeof request.symbol !== "string" || !/^[A-Z0-9]{1,16}$/.test(request.symbol)) {
    throw new TicketError("invalid-input", "symbol must be 1–16 upper-case letters or digits");
  }
  if (request.side !== "long" && request.side !== "short") {
    throw new TicketError("invalid-input", "side must be 'long' or 'short'");
  }
  if (!finitePositive(request.baseUnits)) {
    throw new TicketError("invalid-input", "size must be a positive number");
  }
  if (!Number.isInteger(request.maxSlippageBps) || request.maxSlippageBps < 1) {
    throw new TicketError("invalid-input", "slippage must be a whole number of bps ≥ 1");
  }
  if (request.maxSlippageBps > limits.maxSlippageBps) {
    throw new TicketError("over-limit", `slippage is above the ${limits.maxSlippageBps} bps limit`);
  }
}

/**
 * Limit check for a built order; null when it passes. Shared by the server route (which refuses to
 * return an over-limit transaction) and {@link transition} (which refuses to hold one).
 */
export function checkQuoteLimits(
  quote: Pick<TicketQuote, "notionalUsd" | "maxSlippageBps" | "builtAtMs" | "expiresAtMs">,
  limits: TicketLimits,
): TicketFailure | null {
  const maxNotionalUsd = Math.min(limits.maxNotionalUsd, HARD_MAX_NOTIONAL_USD);
  if (!finitePositive(quote.notionalUsd) || !(quote.notionalUsd <= maxNotionalUsd)) {
    return {
      code: "over-limit",
      message: `Order notional is above the $${maxNotionalUsd} limit.`,
    };
  }
  if (
    !Number.isInteger(quote.maxSlippageBps) ||
    quote.maxSlippageBps < 1 ||
    quote.maxSlippageBps > limits.maxSlippageBps
  ) {
    return { code: "over-limit", message: `Slippage is above the ${limits.maxSlippageBps} bps limit.` };
  }
  if (
    !Number.isFinite(quote.builtAtMs) ||
    !Number.isFinite(quote.expiresAtMs) ||
    quote.expiresAtMs <= quote.builtAtMs ||
    quote.expiresAtMs - quote.builtAtMs > limits.ttlMs
  ) {
    return { code: "over-limit", message: `Ticket expiry is longer than ${limits.ttlMs / 1000} s.` };
  }
  return null;
}

/** True while the quote may still be signed: `nowMs` is before its expiry. */
export const isQuoteFresh = (quote: Pick<TicketQuote, "expiresAtMs">, nowMs: number): boolean =>
  Number.isFinite(quote.expiresAtMs) && nowMs < quote.expiresAtMs;

/** Milliseconds until an "unknown" ticket may be re-quoted; 0 when it may (or is not unknown). */
export function requoteHoldMs(ticket: Pick<Ticket, "state" | "unknownAtMs">, nowMs: number): number {
  if (ticket.state !== "unknown" || ticket.unknownAtMs === null) return 0;
  return Math.max(0, ticket.unknownAtMs + UNKNOWN_HOLD_MS - nowMs);
}

/** Whole seconds left on the quote (0 when expired or absent), for the countdown. */
export function secondsLeft(ticket: Pick<Ticket, "quote">, nowMs: number): number {
  if (!ticket.quote) return 0;
  return Math.max(0, Math.ceil((ticket.quote.expiresAtMs - nowMs) / 1000));
}

export function createTicket(params: {
  id: string;
  origin: TicketOrigin;
  dataMode: "live" | "fixture";
  request: TicketRequest;
  limits?: TicketLimits;
  nowMs: number;
}): Ticket {
  const limits = { ...(params.limits ?? DEFAULT_TICKET_LIMITS) };
  checkLimitsShape(limits);
  checkRequest(params.request, limits);
  return {
    id: params.id,
    origin: params.origin,
    dataMode: params.dataMode,
    state: "draft",
    limits,
    request: { ...params.request },
    quote: null,
    signature: null,
    failure: null,
    unknownAtMs: null,
    updatedAtMs: params.nowMs,
  };
}

function target(ticket: Ticket, event: TicketEvent, nowMs: number): TicketState {
  switch (event.type) {
    case "edit":
      return "draft";
    case "quote":
      return "quoted";
    case "simulated":
      return "simulated";
    case "request-signature":
      return "awaiting-signature";
    case "sent":
      return "sent";
    case "confirmed":
      return "confirmed";
    case "fail":
      return "failed";
    case "reject":
      return "rejected";
    case "unknown":
      return "unknown";
    case "expire":
      return "expired";
    case "reopen":
      // A rejected ticket goes back to its quote while that is still fresh.
      return ticket.quote && isQuoteFresh(ticket.quote, nowMs) ? "quoted" : "expired";
  }
}

function requireFresh(ticket: Ticket, nowMs: number): void {
  if (!ticket.quote || !isQuoteFresh(ticket.quote, nowMs)) {
    throw new TicketError("ticket-expired", "This ticket has expired; build it again.");
  }
}

/**
 * Apply `event` at `nowMs` and return the new ticket (the input is not modified). Throws
 * {@link TicketError} for an illegal move, a fixture ticket leaving draft, an over-limit quote, or
 * a stale quote heading for the wallet.
 */
export function transition(ticket: Ticket, event: TicketEvent, nowMs: number): Ticket {
  const to = target(ticket, event, nowMs);
  if (ticket.dataMode === "fixture" && to !== "draft") {
    throw new TicketError("fixture-ticket", "Fixture data can never become a ticket.");
  }
  if (event.type === "reopen" && ticket.state !== "rejected") {
    throw new TicketError("illegal-transition", `cannot reopen a ${ticket.state} ticket`);
  }
  if (!canTransition(ticket.state, to)) {
    throw new TicketError("illegal-transition", `cannot go from ${ticket.state} to ${to}`);
  }
  if (ticket.state === "unknown" && (to === "quoted" || to === "draft") && requoteHoldMs(ticket, nowMs) > 0) {
    throw new TicketError(
      "unknown-outcome",
      "The last order may have been sent; check it before a new quote (wait 90 s).",
    );
  }
  const left = ticket.state === "unknown" && to !== "unknown";
  const next: Ticket = { ...ticket, state: to, updatedAtMs: nowMs, ...(left ? { unknownAtMs: null } : {}) };

  switch (event.type) {
    case "edit":
      checkRequest(event.request, ticket.limits);
      return { ...next, request: { ...event.request }, quote: null, signature: null, failure: null };
    case "quote": {
      const q = event.quote;
      if (typeof q.txBase64 !== "string" || q.txBase64.length === 0) {
        throw new TicketError("invalid-input", "quote has no transaction");
      }
      const over = checkQuoteLimits(q, ticket.limits);
      if (over) throw new TicketError("over-limit", over.message);
      if (q.maxSlippageBps > ticket.request.maxSlippageBps) {
        throw new TicketError("over-limit", "quote slippage is above the ticket's slippage");
      }
      if (!isQuoteFresh(q, nowMs)) throw new TicketError("ticket-expired", "quote is already expired");
      return { ...next, quote: { ...q }, signature: null, failure: null };
    }
    case "simulated":
    case "request-signature":
      requireFresh(ticket, nowMs);
      return next;
    case "sent":
      if (typeof event.signature !== "string" || event.signature.length === 0) {
        throw new TicketError("invalid-input", "sent needs a signature");
      }
      return { ...next, signature: event.signature };
    case "confirmed":
      return next;
    case "fail":
      return { ...next, failure: { code: event.failure.code, message: event.failure.message } };
    case "reject":
      return { ...next, failure: { code: "rejected", message: "Rejected in the wallet; nothing was sent." } };
    case "unknown":
      return {
        ...next,
        unknownAtMs: nowMs,
        failure: {
          code: "unknown-outcome",
          message: `The order may have been sent — check before retrying. (${event.reason})`,
        },
      };
    case "expire":
      if (ticket.quote && isQuoteFresh(ticket.quote, nowMs)) {
        throw new TicketError("illegal-transition", "the quote has not expired yet");
      }
      return next;
    case "reopen":
      return { ...next, failure: null };
  }
}

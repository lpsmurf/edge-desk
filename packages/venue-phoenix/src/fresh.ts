/**
 * Order errors and freshness checks for Phoenix tickets. No SDK or network imports, so the browser
 * can run {@link assertTicketFresh} right before the wallet prompt without bundling the Phoenix SDK
 * (import "@edge-desk/venue-phoenix/fresh"). Re-exported unchanged from orders.ts.
 */

export type PhoenixOrderErrorCode =
  | "account-not-activated"
  | "unknown-symbol"
  | "market-inactive"
  | "invalid-input"
  | "builder-unavailable"
  | "stale-market-data"
  | "ticket-expired"
  | "order-build-failed"
  | "api-error"
  | "rpc-error";

/** Stable public messages. Upstream text, URLs and response bodies never reach `message`. */
export const PHOENIX_ORDER_ERROR_MESSAGES: Record<PhoenixOrderErrorCode, string> = {
  "account-not-activated": "This wallet has no active Phoenix trader account.",
  "unknown-symbol": "Unknown Phoenix market.",
  "market-inactive": "This Phoenix market is not trading right now.",
  "invalid-input": "Invalid order input.",
  "builder-unavailable": "Flight routing is unavailable or its fee does not match the approved rate.",
  "stale-market-data": "Phoenix market data is too old or from the future; refresh and try again.",
  "ticket-expired": "This order ticket has expired; build it again.",
  "order-build-failed": "Could not build the Phoenix order.",
  "api-error": "The Phoenix API is unavailable.",
  "rpc-error": "The Solana RPC is unavailable.",
};

/**
 * Typed failure. A build either returns a whole transaction or throws this; never a partial one.
 * `message` is a stable public text (custom text only for our own input validation); the raw
 * upstream error, if any, sits in a non-enumerable `cause` for server logs only.
 */
export class PhoenixOrderError extends Error {
  readonly code: PhoenixOrderErrorCode;
  /** For "account-not-activated": what the user has to do first. */
  readonly onboarding: string | undefined;

  constructor(
    code: PhoenixOrderErrorCode,
    options: { message?: string; onboarding?: string; cause?: unknown } = {},
  ) {
    super(options.message ?? PHOENIX_ORDER_ERROR_MESSAGES[code]);
    this.name = "PhoenixOrderError";
    this.code = code;
    this.onboarding = options.onboarding;
    if (options.cause !== undefined) {
      Object.defineProperty(this, "cause", { value: options.cause, enumerable: false, configurable: true });
    }
  }
}

/** Market stats older than this are refused. */
export const MARK_MAX_AGE_MS = 10_000;
/** Market stats stamped further in the future than this are refused (clock skew). */
export const MARK_MAX_FUTURE_SKEW_MS = 2_000;
/** A built ticket is valid for this long; the UI must call {@link assertTicketFresh} before signing. */
export const TICKET_TTL_MS = 30_000;

/**
 * Ticket expiry: TICKET_TTL_MS after the older of build time and the mark's own timestamp, so the
 * price a signature relies on is never older than the TTL at signing.
 */
export function ticketExpiresAtMs(builtAtMs: number, markTimeMs: number): number {
  return Math.min(builtAtMs, markTimeMs) + TICKET_TTL_MS;
}

/** Throws "stale-market-data" unless the mark is at most 10 s old and at most 2 s in the future. */
export function assertMarkFresh(markTimeMs: number, nowMs: number): void {
  if (
    !Number.isFinite(markTimeMs) ||
    nowMs - markTimeMs > MARK_MAX_AGE_MS ||
    markTimeMs - nowMs > MARK_MAX_FUTURE_SKEW_MS
  ) {
    throw new PhoenixOrderError("stale-market-data");
  }
}

/** Throws "ticket-expired" once `nowMs` reaches the ticket's `expiresAt`. Call before asking the wallet to sign. */
export function assertTicketFresh(summary: { expiresAt: string }, nowMs: number): void {
  const expires = Date.parse(summary.expiresAt);
  if (!Number.isFinite(expires) || nowMs >= expires) throw new PhoenixOrderError("ticket-expired");
}

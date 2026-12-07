import {
  isQuoteFresh,
  requoteHoldMs,
  type Ticket,
  type TicketQuote,
  type TicketRequest,
} from "@edge-desk/ticket";
import { assertTicketFresh } from "@edge-desk/venue-phoenix/fresh";

/**
 * What the drawer's approve button may do (spec 004, FR-003). The rule: the wallet is only ever
 * asked to sign an order the user has seen. A ticket that is not freshly simulated is rebuilt and
 * shown, and needs a second click; it is never rebuilt and signed in one go.
 */
export type ApproveAction =
  | { kind: "sign" }
  | { kind: "requote"; why: string }
  | { kind: "disabled"; why: string };

export interface ApproveInput {
  ticket: Ticket | null;
  /** Server summary of the current quote (for assertTicketFresh). */
  summary: { expiresAt: string } | null;
  /** The form still says what the ticket holds. */
  formMatches: boolean;
  hasAccount: boolean;
  busy: boolean;
  /** An earlier order for this wallet is sent or unknown and not yet resolved or dismissed. */
  pendingOrder?: boolean;
  nowMs: number;
}

const sameRequest = (a: TicketRequest, b: TicketRequest) =>
  a.symbol === b.symbol &&
  a.side === b.side &&
  a.baseUnits === b.baseUnits &&
  a.maxSlippageBps === b.maxSlippageBps;

export { sameRequest };

export function approveAction(p: ApproveInput): ApproveAction {
  const t = p.ticket;
  if (!p.hasAccount) return { kind: "disabled", why: "Connect a wallet first." };
  if (p.busy) return { kind: "disabled", why: "Working…" };
  if (p.pendingOrder) {
    return {
      kind: "disabled",
      why: "An earlier order for this wallet is still pending; wait for it to resolve or dismiss it.",
    };
  }
  if (!t?.quote || !p.summary) return { kind: "disabled", why: "Get a quote first." };
  if (!p.formMatches) return { kind: "disabled", why: "The order changed; get a new quote first." };
  switch (t.state) {
    case "unknown": {
      const s = Math.ceil(requoteHoldMs(t, p.nowMs) / 1000);
      return {
        kind: "disabled",
        why:
          s > 0
            ? `The last order may have been sent; check it. New quotes in ${s}s.`
            : "The last order may have been sent; check it before a new quote.",
      };
    }
    case "awaiting-signature":
    case "sent":
    case "confirmed":
    case "draft":
      return { kind: "disabled", why: "" };
    case "simulated": {
      let fresh = isQuoteFresh(t.quote, p.nowMs);
      try {
        assertTicketFresh(p.summary, p.nowMs);
      } catch {
        fresh = false;
      }
      return fresh ? { kind: "sign" } : { kind: "requote", why: "The quote expired; refresh it to review." };
    }
    default:
      // quoted (e.g. back from a rejection), expired, rejected, failed: rebuild and show first.
      return { kind: "requote", why: "Refresh the quote and review it before approving." };
  }
}

/**
 * Last gate, inside the wallet lock right before the wallet is asked: both the server's absolute
 * ticket expiry (which bounds the Phoenix mark's age) and the client's received-time deadline must
 * still hold. Earlier checks run before slow async steps (PDA derivation, block-height read).
 */
export function canAskWallet(
  summary: { expiresAt: string },
  quote: Pick<TicketQuote, "expiresAtMs"> | null | undefined,
  nowMs: number,
): boolean {
  if (!quote || !isQuoteFresh(quote, nowMs)) return false;
  try {
    assertTicketFresh(summary, nowMs);
  } catch {
    return false;
  }
  return true;
}

/** Client-clock quote: the deadline is when we received it plus the server's TTL, so clock skew cannot stretch it. */
export function clientQuoteTimes(
  summary: { builtAt: string; expiresAt: string },
  receivedAtMs: number,
): Pick<TicketQuote, "builtAtMs" | "expiresAtMs"> {
  const ttl = Date.parse(summary.expiresAt) - Date.parse(summary.builtAt);
  return { builtAtMs: receivedAtMs, expiresAtMs: receivedAtMs + (Number.isFinite(ttl) ? ttl : 0) };
}

/** Seconds the wallet answered after the deadline (0 when in time). */
export const lateBySec = (quote: Pick<TicketQuote, "expiresAtMs">, nowMs: number): number =>
  Math.max(0, Math.ceil((nowMs - quote.expiresAtMs) / 1000));

/** Next confirmation poll delay: back to the base after an answer, doubling (to 15 s) after an error. */
export const nextPollDelay = (prevMs: number, ok: boolean, baseMs = 3_000, maxMs = 15_000): number =>
  ok ? baseMs : Math.min(maxMs, Math.max(baseMs, prevMs) * 2);

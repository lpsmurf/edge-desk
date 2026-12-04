import {
  checkPhoenixQuote,
  DEFAULT_TICKET_LIMITS,
  phoenixQuoteNotionalUsd,
  TicketError,
  type TicketFailure,
  type TicketLimits,
  type TicketQuote,
  type TicketRequest,
} from "@edge-desk/ticket";
import { clientQuoteTimes } from "./approve";
import type { SignatureStatus } from "./solana-rpc";
import type { TicketRouteError, TicketRouteOk } from "./ticket-route";

/** Browser calls to the ticket routes. Only public data crosses: wallet address and order inputs. */

export type TicketResponse = { ok: true; data: TicketRouteOk } | { ok: false; error: TicketRouteError };

export async function requestTicket(request: TicketRequest, authority: string): Promise<TicketResponse> {
  try {
    const res = await fetch("/api/ticket/phoenix", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        authority,
        symbol: request.symbol,
        side: request.side,
        baseUnits: String(request.baseUnits),
        maxSlippageBps: request.maxSlippageBps,
      }),
    });
    const body = (await res.json()) as TicketRouteOk | TicketRouteError;
    return res.ok && "txBase64" in body
      ? { ok: true, data: body }
      : { ok: false, error: body as TicketRouteError };
  } catch {
    return { ok: false, error: { code: "api-error", message: "Could not reach the ticket service." } };
  }
}

/**
 * The browser's own trusted ticket policy: the demo limits ($100, 50 bps, 30 s). A response can
 * tighten it (the server's env may be stricter), never loosen it.
 */
export const CLIENT_TICKET_POLICY: Readonly<TicketLimits> = DEFAULT_TICKET_LIMITS;

const positiveNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/**
 * Per-field minimum of {@link CLIENT_TICKET_POLICY} and the response's limits, or null when the
 * response limits are malformed (missing, wrong type, non-finite, ≤ 0, fractional bps): those are
 * refused, never replaced by a default.
 */
export function clientLimits(response: unknown): TicketLimits | null {
  const l = response as Partial<Record<keyof TicketLimits, unknown>> | null;
  if (typeof l !== "object" || l === null) return null;
  const { maxNotionalUsd, maxSlippageBps, ttlMs } = l;
  if (!positiveNumber(maxNotionalUsd) || !positiveNumber(ttlMs)) return null;
  if (!positiveNumber(maxSlippageBps) || !Number.isInteger(maxSlippageBps)) return null;
  const p = CLIENT_TICKET_POLICY;
  return {
    maxNotionalUsd: Math.min(p.maxNotionalUsd, maxNotionalUsd),
    maxSlippageBps: Math.min(p.maxSlippageBps, maxSlippageBps),
    ttlMs: Math.min(p.ttlMs, ttlMs),
  };
}

/**
 * The browser's own check of a route response before it accepts the quote (it does not trust the
 * server's): the Phoenix size cap, oracle presence, mark/oracle divergence, short notional,
 * slippage and expiry, under {@link clientLimits}. Null when it passes.
 */
export function checkResponseQuote(data: TicketRouteOk): TicketFailure | null {
  const limits = clientLimits(data.limits);
  if (!limits) return { code: "invalid-limits", message: "The ticket service sent malformed limits." };
  return checkPhoenixQuote(data.summary, limits);
}

/**
 * The state-machine quote for a route response, on the client clock: deadline = receive time +
 * (expiresAt − builtAt). Notional is at the adverse price limit (max(mark, oracle) for a short).
 * Throws "over-limit" when {@link checkResponseQuote} refuses the response.
 */
export function quoteFromResponse(data: TicketRouteOk, receivedAtMs: number): TicketQuote {
  const bad = checkResponseQuote(data);
  if (bad) throw new TicketError("over-limit", bad.message);
  const s = data.summary;
  return {
    txBase64: data.txBase64,
    notionalUsd: phoenixQuoteNotionalUsd(s),
    maxSlippageBps: s.maxSlippageBps,
    ...clientQuoteTimes(s, receivedAtMs),
  };
}

export async function fetchTxStatus(signature: string): Promise<SignatureStatus | null> {
  try {
    const res = await fetch(`/api/tx-status?signature=${encodeURIComponent(signature)}`, {
      cache: "no-store",
    });
    if (!res.ok) return null;
    return ((await res.json()) as { status: SignatureStatus }).status;
  } catch {
    return null;
  }
}

export const solscanTx = (signature: string) => `https://solscan.io/tx/${signature}`;

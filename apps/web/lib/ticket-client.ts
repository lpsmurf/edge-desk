import {
  checkPhoenixQuote,
  DEFAULT_TICKET_LIMITS,
  PHOENIX_HARD_CAP_NOTIONAL_USD,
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

/** The most the browser accepts, whatever limits a response claims. */
export const CLIENT_HARD_LIMITS: Readonly<TicketLimits> = Object.freeze({
  maxNotionalUsd: PHOENIX_HARD_CAP_NOTIONAL_USD,
  maxSlippageBps: 5000,
  ttlMs: DEFAULT_TICKET_LIMITS.ttlMs,
});

const clampOne = (v: number, cap: number) => (Number.isFinite(v) && v > 0 ? Math.min(v, cap) : cap);

/** Server-reported limits, lowered to {@link CLIENT_HARD_LIMITS}: a response can tighten, never loosen. */
export function clampLimits(l: TicketLimits): TicketLimits {
  const c = CLIENT_HARD_LIMITS;
  return {
    maxNotionalUsd: clampOne(l.maxNotionalUsd, c.maxNotionalUsd),
    maxSlippageBps: clampOne(l.maxSlippageBps, c.maxSlippageBps),
    ttlMs: clampOne(l.ttlMs, c.ttlMs),
  };
}

/**
 * The browser's own check of a route response before it accepts the quote (it does not trust the
 * server's): the Phoenix size cap, oracle presence, mark/oracle divergence and short notional, under
 * the clamped limits. Null when it passes.
 */
export function checkResponseQuote(data: TicketRouteOk): TicketFailure | null {
  return checkPhoenixQuote(data.summary, clampLimits(data.limits));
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

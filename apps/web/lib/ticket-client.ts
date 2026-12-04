import { phoenixQuoteNotionalUsd, type TicketQuote, type TicketRequest } from "@edge-desk/ticket";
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
 * The state-machine quote for a route response, on the client clock: deadline = receive time +
 * (expiresAt − builtAt). Notional is at the adverse price limit (max(mark, oracle) for a short).
 */
export function quoteFromResponse(data: TicketRouteOk, receivedAtMs: number): TicketQuote {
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

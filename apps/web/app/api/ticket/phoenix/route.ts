import { TxCheckError, verifyOrderTx } from "@edge-desk/ticket";
import {
  buildOrderTicket,
  DEFAULT_SOLANA_RPC_URL,
  PHOENIX_PROGRAM_ID,
  traderAccountFor,
} from "@edge-desk/venue-phoenix";
import { clientKey, createRateLimiter, rateLimitedResponse } from "@/lib/rate-limit";
import { readBodyCapped } from "@/lib/read-body";
import { simulateTransaction } from "@/lib/solana-rpc";
import { handleTicketRequest, limitsFromEnv, MAX_BODY_BYTES } from "@/lib/ticket-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "cache-control": "no-store" };
/** Per network call (Phoenix API or RPC). */
const TIMEOUT_MS = 5_000;
/** A ticket costs a few Phoenix + RPC calls; 10 per minute per IP is plenty for a person. */
const limit = createRateLimiter({ capacity: 10, windowMs: 60_000 });

export async function POST(request: Request) {
  const rate = limit(clientKey(request.headers));
  if (!rate.ok) return rateLimitedResponse(rate.retryAfterSec);
  const raw = await readBodyCapped(request, MAX_BODY_BYTES);
  if (raw === null) {
    return Response.json(
      { code: "invalid-input", message: "Request body is too large." },
      { status: 413, headers },
    );
  }
  // Server env only; never part of a response.
  const rpcUrl = process.env.SOLANA_RPC_URL || DEFAULT_SOLANA_RPC_URL;
  const { status, body } = await handleTicketRequest(raw, {
    build: (input, { timeoutMs }) => buildOrderTicket(input, { rpcUrl, timeoutMs }),
    simulate: (txBase64) => simulateTransaction(txBase64, { url: rpcUrl, timeoutMs: TIMEOUT_MS }),
    verify: async (txBase64, feePayer, claimedTrader) => {
      // Recompute the trader PDA with the SDK; the summary's value must match it and the bytes.
      const traderAccount = await traderAccountFor(feePayer);
      if (claimedTrader !== traderAccount) throw new TxCheckError("trader-account");
      verifyOrderTx(txBase64, { feePayer, traderAccount, phoenixProgramId: PHOENIX_PROGRAM_ID });
    },
    limits: limitsFromEnv(process.env),
    timeoutMs: TIMEOUT_MS,
  });
  if ("code" in body) console.warn(`ticket/phoenix: ${body.code}`);
  return Response.json(body, { status, headers });
}

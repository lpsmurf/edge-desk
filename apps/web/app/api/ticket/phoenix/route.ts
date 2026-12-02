import {
  buildMarketOrderTx,
  DEFAULT_SOLANA_RPC_URL,
  decodeTx,
  previewMargin,
} from "@edge-desk/venue-phoenix";
import { simulateTransaction } from "@/lib/solana-rpc";
import { handleTicketRequest, limitsFromEnv } from "@/lib/ticket-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "cache-control": "no-store" };
/** Per network call (Phoenix API or RPC). */
const TIMEOUT_MS = 5_000;

export async function POST(request: Request) {
  // Server env only; never part of a response.
  const rpcUrl = process.env.SOLANA_RPC_URL || DEFAULT_SOLANA_RPC_URL;
  const { status, body } = await handleTicketRequest(await request.text(), {
    build: (input, { timeoutMs }) => buildMarketOrderTx(input, { rpcUrl, timeoutMs }),
    margin: (authority, symbol, side, baseUnits, options) =>
      previewMargin(authority, symbol, side, baseUnits, options),
    simulate: (txBase64) => simulateTransaction(txBase64, { url: rpcUrl, timeoutMs: TIMEOUT_MS }),
    decode: decodeTx,
    limits: limitsFromEnv(process.env),
    timeoutMs: TIMEOUT_MS,
  });
  if ("code" in body) console.warn(`ticket/phoenix: ${body.code}`);
  return Response.json(body, { status, headers });
}

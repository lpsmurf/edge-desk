import { DEFAULT_SOLANA_RPC_URL } from "@edge-desk/venue-phoenix";
import { clientKey, createRateLimiter, rateLimitedResponse } from "@/lib/rate-limit";
import {
  getConfirmedBlockHeight,
  getFinalizedBlockHeight,
  isBlockhashValid,
  lookupSignature,
  RpcError,
} from "@/lib/solana-rpc";
import { txStatus } from "@/lib/tx-status";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "cache-control": "no-store" };
/** The drawer polls every 3 s while confirming (20/min); 30 per minute per IP leaves headroom. */
const limit = createRateLimiter({ capacity: 30, windowMs: 60_000 });

/**
 * GET /api/tx-status[?signature=…][&blockhash=…] — read-only status of a sent transaction, the
 * finalized and confirmed block heights and whether the blockhash is still valid (see lib/tx-status.ts).
 */
export async function GET(request: Request) {
  const rate = limit(clientKey(request.headers));
  if (!rate.ok) return rateLimitedResponse(rate.retryAfterSec);
  const params = new URL(request.url).searchParams;
  const signature = params.get("signature");
  const blockhash = params.get("blockhash");
  const rpc = { url: process.env.SOLANA_RPC_URL || DEFAULT_SOLANA_RPC_URL, timeoutMs: 5_000 };
  try {
    const r = await txStatus(
      signature,
      {
        blockHeight: () => getFinalizedBlockHeight(rpc),
        confirmedBlockHeight: () => getConfirmedBlockHeight(rpc),
        lookup: (sig) => lookupSignature(sig, rpc),
        blockhashValid: (hash) => isBlockhashValid(hash, rpc),
      },
      blockhash,
    );
    if (!r.ok) {
      return Response.json(
        {
          code: "invalid-input",
          message: "signature must be a base58 64-byte signature; blockhash a base58 32-byte hash.",
        },
        { status: 400, headers },
      );
    }
    return Response.json(r.body, { headers });
  } catch (err) {
    const code = err instanceof RpcError ? err.code : "rpc-error";
    return Response.json({ code, message: "The Solana RPC is unavailable." }, { status: 502, headers });
  }
}

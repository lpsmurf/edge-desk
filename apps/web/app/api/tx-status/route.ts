import { DEFAULT_SOLANA_RPC_URL } from "@edge-desk/venue-phoenix";
import { clientKey, createRateLimiter, rateLimitedResponse } from "@/lib/rate-limit";
import { getFinalizedBlockHeight, lookupSignature, RpcError } from "@/lib/solana-rpc";
import { txStatus } from "@/lib/tx-status";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "cache-control": "no-store" };
/** The drawer polls every 3 s while confirming (20/min); 30 per minute per IP leaves headroom. */
const limit = createRateLimiter({ capacity: 30, windowMs: 60_000 });

/**
 * GET /api/tx-status[?signature=…] — read-only status of a sent transaction plus the finalized
 * block height (see lib/tx-status.ts). Without a signature, only the block height.
 */
export async function GET(request: Request) {
  const rate = limit(clientKey(request.headers));
  if (!rate.ok) return rateLimitedResponse(rate.retryAfterSec);
  const signature = new URL(request.url).searchParams.get("signature");
  const rpc = { url: process.env.SOLANA_RPC_URL || DEFAULT_SOLANA_RPC_URL, timeoutMs: 5_000 };
  try {
    const r = await txStatus(signature, {
      blockHeight: () => getFinalizedBlockHeight(rpc),
      lookup: (sig) => lookupSignature(sig, rpc),
    });
    if (!r.ok) {
      return Response.json(
        { code: "invalid-input", message: "signature must be a base58 64-byte signature." },
        { status: 400, headers },
      );
    }
    return Response.json(r.body, { headers });
  } catch (err) {
    const code = err instanceof RpcError ? err.code : "rpc-error";
    return Response.json({ code, message: "The Solana RPC is unavailable." }, { status: 502, headers });
  }
}

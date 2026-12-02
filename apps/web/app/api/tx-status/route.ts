import { isSignature } from "@edge-desk/ticket";
import { DEFAULT_SOLANA_RPC_URL } from "@edge-desk/venue-phoenix";
import { getSignatureStatus, RpcError } from "@/lib/solana-rpc";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "cache-control": "no-store" };

/** GET /api/tx-status?signature=… — read-only confirmation status of a sent transaction. */
export async function GET(request: Request) {
  const signature = new URL(request.url).searchParams.get("signature");
  if (!isSignature(signature)) {
    return Response.json(
      { code: "invalid-input", message: "signature must be a base58 64-byte signature." },
      { status: 400, headers },
    );
  }
  try {
    const status = await getSignatureStatus(signature, {
      url: process.env.SOLANA_RPC_URL || DEFAULT_SOLANA_RPC_URL,
      timeoutMs: 5_000,
    });
    return Response.json({ status, source: "solana-rpc", checkedAt: new Date().toISOString() }, { headers });
  } catch (err) {
    const code = err instanceof RpcError ? err.code : "rpc-error";
    return Response.json({ code, message: "The Solana RPC is unavailable." }, { status: 502, headers });
  }
}

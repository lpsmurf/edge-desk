import { isSignature } from "@edge-desk/ticket";
import type { SignatureStatus } from "@/lib/solana-rpc";

/**
 * GET /api/tx-status logic (spec 004, FR-005). Read-only. Returns the signature's status and the
 * current finalized block height, so the browser can tell that a pending order can no longer land:
 * the block height is read FIRST, then the signature is looked up in the full history. If the
 * height is already past the transaction's lastValidBlockHeight and the signature is still not
 * found afterwards, it never will be. Without a signature only the block height is returned.
 */

export interface TxStatusDeps {
  blockHeight: () => Promise<number>;
  lookup: (signature: string) => Promise<{ found: boolean; status: SignatureStatus }>;
  now?: () => number;
}

export interface TxStatusBody {
  /** null when no signature was asked about. "pending" covers "not found". */
  status: SignatureStatus | null;
  /** Whether the signature is known to the cluster (history included); null without a signature. */
  found: boolean | null;
  /** Finalized block height, read before the signature lookup. */
  blockHeight: number;
  source: "solana-rpc";
  checkedAt: string;
}

export async function txStatus(
  signature: string | null,
  deps: TxStatusDeps,
): Promise<{ ok: true; body: TxStatusBody } | { ok: false; status: 400 }> {
  if (signature !== null && !isSignature(signature)) return { ok: false, status: 400 };
  const blockHeight = await deps.blockHeight();
  const looked = signature === null ? null : await deps.lookup(signature);
  return {
    ok: true,
    body: {
      status: looked?.status ?? null,
      found: looked?.found ?? null,
      blockHeight,
      source: "solana-rpc",
      checkedAt: new Date((deps.now ?? Date.now)()).toISOString(),
    },
  };
}

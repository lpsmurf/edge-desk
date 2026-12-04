import { isPublicKey, isSignature } from "@edge-desk/ticket";
import type { SignatureStatus } from "@/lib/solana-rpc";

/**
 * GET /api/tx-status logic (spec 004, FR-005). Read-only. Returns the signature's status and the
 * current finalized block height, so the browser can tell that a pending order can no longer land:
 * the block height is read FIRST, then the signature is looked up in the full history. If the
 * height is already past the transaction's lastValidBlockHeight and the signature is still not
 * found afterwards, it never will be. With a blockhash, isBlockhashValid (confirmed) is read after
 * the height and before the lookup, so the browser can also require the blockhash to be expired.
 * Without a signature or blockhash those parts are null. The confirmed block height is returned
 * too: the browser bounds a ticket's claimed lastValidBlockHeight against it before signing.
 */

export interface TxStatusDeps {
  blockHeight: () => Promise<number>;
  confirmedBlockHeight: () => Promise<number>;
  lookup: (signature: string) => Promise<{ found: boolean; status: SignatureStatus }>;
  blockhashValid: (blockhash: string) => Promise<boolean>;
  now?: () => number;
}

export interface TxStatusBody {
  /** null when no signature was asked about. "pending" covers "not found". */
  status: SignatureStatus | null;
  /** Whether the signature is known to the cluster (history included); null without a signature. */
  found: boolean | null;
  /** Finalized block height, read before the signature lookup. */
  blockHeight: number;
  /** Confirmed block height (>= finalized), read right after it. */
  confirmedBlockHeight: number;
  /** isBlockhashValid(blockhash, confirmed); null without a blockhash. */
  blockhashValid: boolean | null;
  source: "solana-rpc";
  checkedAt: string;
}

export async function txStatus(
  signature: string | null,
  deps: TxStatusDeps,
  blockhash: string | null = null,
): Promise<{ ok: true; body: TxStatusBody } | { ok: false; status: 400 }> {
  if (signature !== null && !isSignature(signature)) return { ok: false, status: 400 };
  if (blockhash !== null && !isPublicKey(blockhash)) return { ok: false, status: 400 };
  const blockHeight = await deps.blockHeight();
  const confirmedBlockHeight = await deps.confirmedBlockHeight();
  const blockhashValid = blockhash === null ? null : await deps.blockhashValid(blockhash);
  const looked = signature === null ? null : await deps.lookup(signature);
  return {
    ok: true,
    body: {
      status: looked?.status ?? null,
      found: looked?.found ?? null,
      blockHeight,
      confirmedBlockHeight,
      blockhashValid,
      source: "solana-rpc",
      checkedAt: new Date((deps.now ?? Date.now)()).toISOString(),
    },
  };
}

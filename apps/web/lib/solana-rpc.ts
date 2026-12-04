/**
 * Minimal Solana JSON-RPC calls for the server routes. Server-only: the RPC URL may carry a
 * provider key, so it is never put in a response or an error message.
 */

export class RpcError extends Error {
  constructor(
    readonly code: "rpc-error" | "upstream-timeout",
    options: { cause?: unknown } = {},
  ) {
    super(code === "upstream-timeout" ? "The Solana RPC did not answer in time." : "The Solana RPC failed.");
    this.name = "RpcError";
    if (options.cause !== undefined) {
      Object.defineProperty(this, "cause", { value: options.cause, enumerable: false, configurable: true });
    }
  }
}

export interface RpcOptions {
  url: string;
  timeoutMs: number;
  fetch?: typeof fetch;
}

async function rpcCall<T>(method: string, params: unknown[], opts: RpcOptions): Promise<T> {
  const doFetch = opts.fetch ?? fetch;
  let body: { result?: T; error?: unknown };
  try {
    const res = await doFetch(opts.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(opts.timeoutMs),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    body = (await res.json()) as typeof body;
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    throw new RpcError(name === "TimeoutError" || name === "AbortError" ? "upstream-timeout" : "rpc-error", {
      cause: err,
    });
  }
  if (body.error !== undefined || body.result === undefined) {
    throw new RpcError("rpc-error", { cause: body.error });
  }
  return body.result;
}

export interface SimulationResult {
  ok: boolean;
  /** On-chain error as JSON text (trimmed); null when the simulation succeeded. */
  err: string | null;
  logs: string[];
  unitsConsumed: number | null;
  source: "solana-rpc";
  simulatedAt: string;
}

export const MAX_LOG_LINES = 30;
export const MAX_LOG_LINE_CHARS = 200;

/** Last {@link MAX_LOG_LINES} log lines, each cut to {@link MAX_LOG_LINE_CHARS} characters. */
export function trimLogs(logs: unknown): string[] {
  if (!Array.isArray(logs)) return [];
  return logs
    .filter((l): l is string => typeof l === "string")
    .slice(-MAX_LOG_LINES)
    .map((l) => (l.length > MAX_LOG_LINE_CHARS ? `${l.slice(0, MAX_LOG_LINE_CHARS)}…` : l));
}

/**
 * Simulate an unsigned transaction exactly as built: signatures are not checked (there are none)
 * and the blockhash is not replaced, so an expired blockhash fails here instead of in the wallet.
 */
export async function simulateTransaction(txBase64: string, opts: RpcOptions): Promise<SimulationResult> {
  const result = await rpcCall<{
    value: { err: unknown; logs?: unknown; unitsConsumed?: unknown };
  }>(
    "simulateTransaction",
    [
      txBase64,
      { encoding: "base64", sigVerify: false, replaceRecentBlockhash: false, commitment: "confirmed" },
    ],
    opts,
  );
  const { err, logs, unitsConsumed } = result.value;
  const errText = err === null || err === undefined ? null : JSON.stringify(err).slice(0, 300);
  return {
    ok: errText === null,
    err: errText,
    logs: trimLogs(logs),
    unitsConsumed: typeof unitsConsumed === "number" ? unitsConsumed : null,
    source: "solana-rpc",
    simulatedAt: new Date().toISOString(),
  };
}

export type SignatureStatus = "pending" | "processed" | "confirmed" | "finalized" | "failed";

/** Commitment reached by a signature, or "failed" when it landed with an error. */
export async function getSignatureStatus(signature: string, opts: RpcOptions): Promise<SignatureStatus> {
  const result = await rpcCall<{
    value: ({ err: unknown; confirmationStatus?: string | null } | null)[];
  }>("getSignatureStatuses", [[signature], { searchTransactionHistory: false }], opts);
  const s = result.value[0];
  if (!s) return "pending";
  if (s.err !== null && s.err !== undefined) return "failed";
  const c = s.confirmationStatus;
  return c === "processed" || c === "confirmed" || c === "finalized" ? c : "pending";
}

/**
 * Like {@link getSignatureStatus}, but searching the full transaction history and telling "not
 * found" apart from "found, not yet confirmed". Used to decide that an expired order did not land.
 */
export async function lookupSignature(
  signature: string,
  opts: RpcOptions,
): Promise<{ found: boolean; status: SignatureStatus }> {
  const result = await rpcCall<{
    value: ({ err: unknown; confirmationStatus?: string | null } | null)[];
  }>("getSignatureStatuses", [[signature], { searchTransactionHistory: true }], opts);
  const s = result.value[0];
  if (!s) return { found: false, status: "pending" };
  if (s.err !== null && s.err !== undefined) return { found: true, status: "failed" };
  const c = s.confirmationStatus;
  // Found in history without a commitment level: old enough to be rooted.
  return { found: true, status: c === "processed" || c === "confirmed" ? c : "finalized" };
}

/** Current block height at the given commitment. */
async function getBlockHeight(commitment: "finalized" | "confirmed", opts: RpcOptions): Promise<number> {
  const h = await rpcCall<unknown>("getBlockHeight", [{ commitment }], opts);
  if (typeof h !== "number" || !Number.isSafeInteger(h) || h < 0) throw new RpcError("rpc-error");
  return h;
}

/** Current block height at "finalized" commitment. */
export const getFinalizedBlockHeight = (opts: RpcOptions): Promise<number> =>
  getBlockHeight("finalized", opts);

/**
 * Current block height at "confirmed" commitment: the reference for checking a ticket's claimed
 * lastValidBlockHeight before the wallet is asked.
 */
export const getConfirmedBlockHeight = (opts: RpcOptions): Promise<number> =>
  getBlockHeight("confirmed", opts);

/**
 * isBlockhashValid at "confirmed" commitment. Not "finalized": a recent, not-yet-finalized blockhash
 * reads as invalid there although a transaction using it can still land; at "confirmed" it reads as
 * valid, so it keeps blocking a dismissal.
 */
export async function isBlockhashValid(blockhash: string, opts: RpcOptions): Promise<boolean> {
  const r = await rpcCall<{ value?: unknown }>(
    "isBlockhashValid",
    [blockhash, { commitment: "confirmed" }],
    opts,
  );
  if (typeof r?.value !== "boolean") throw new RpcError("rpc-error");
  return r.value;
}

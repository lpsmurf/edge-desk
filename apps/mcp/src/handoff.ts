// Hand-off link for "Your agent prepares, you approve in Solflare". Pure: validates and builds a URL
// that carries only the order request. Nothing here signs, sends or touches a wallet.
import { buildHandoffUrl, type HandoffRequest, validateHandoff } from "@edge-desk/ticket";

export const DEFAULT_EDGE_DESK_URL = "http://localhost:3055";
export const HANDOFF_NOTE = "Open this link; review and approve in Solflare. This tool cannot sign.";

export interface OpenOrderInput {
  symbol: string;
  /** buy/sell (MCP) or long/short (CLI); buy = long, sell = short. */
  side: "buy" | "sell" | "long" | "short";
  baseUnits: number;
  maxSlippageBps?: number | undefined;
  note?: string | undefined;
}

export interface OpenOrderResult {
  url: string;
  summary: string;
  note: string;
}

export function edgeDeskUrl(env: NodeJS.ProcessEnv = process.env): string {
  const v = env.EDGE_DESK_URL?.trim();
  if (!v) return DEFAULT_EDGE_DESK_URL;
  try {
    const { protocol } = new URL(v);
    if (protocol === "http:" || protocol === "https:") return v;
  } catch {
    // fall through
  }
  throw new Error("EDGE_DESK_URL must be an http:// or https:// URL");
}

/** Throws one Error listing every rejected field. */
export function openOrderInWallet(input: OpenOrderInput, base: string = edgeDeskUrl()): OpenOrderResult {
  const side = input.side === "buy" ? "long" : input.side === "sell" ? "short" : input.side;
  const r = validateHandoff({
    symbol: input.symbol,
    side,
    baseUnits: input.baseUnits,
    maxSlippageBps: input.maxSlippageBps ?? 30,
    note: input.note,
  });
  if (!r.ok) throw new Error(`invalid order request: ${r.errors.join("; ")}`);
  const q: HandoffRequest = r.request;
  return {
    url: buildHandoffUrl(base, q),
    summary: `${q.side} ${q.baseUnits} ${q.symbol} on Phoenix, max slippage ${q.maxSlippageBps} bps (not quoted yet)`,
    note: HANDOFF_NOTE,
  };
}

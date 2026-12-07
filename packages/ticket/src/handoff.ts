// "Your agent prepares, you approve in Solflare": a link that carries ONLY an order request.
// Never put tx bytes, a wallet address, a signature or a key in it; parsing ignores any extra param.
import { pinnedPhoenixMarket } from "./phoenix-markets.js";
import { DEFAULT_TICKET_LIMITS, type TicketRequest, type TicketSide } from "./state.js";

export const HANDOFF_NOTE_MAX = 140;
const MAX_BASE_UNITS = 1e12;
const DECIMAL = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
/** Longest size string tested; anything longer is rejected before the regex runs. */
const SIZE_MAX_CHARS = 40;
const INTEGER = /^\d+$/;

export interface HandoffRequest extends TicketRequest {
  /** Plain text from the preparer. Render as text only, never HTML. */
  note?: string;
}

export type HandoffParse = { ok: true; request: HandoffRequest } | { ok: false; errors: string[] };

type ParamsLike = { get(name: string): string | null };

/** Query-string key order is fixed so links are stable. */
export function buildHandoffUrl(base: string, req: HandoffRequest): string {
  const u = new URL(base);
  u.searchParams.set("symbol", req.symbol);
  u.searchParams.set("side", req.side);
  u.searchParams.set("size", String(req.baseUnits));
  u.searchParams.set("slippage", String(req.maxSlippageBps));
  if (req.note) u.searchParams.set("note", req.note);
  return u.toString();
}

/** True when the query string has any hand-off parameter (so the page knows to open the drawer). */
export function hasHandoffParams(p: ParamsLike): boolean {
  return ["symbol", "side", "size", "slippage", "note"].some((k) => p.get(k) !== null);
}

/** Strict validation of an order request (used by the URL parser and the MCP tool). */
export function validateHandoff(input: {
  symbol: unknown;
  side: unknown;
  baseUnits: unknown;
  maxSlippageBps: unknown;
  note?: unknown;
}): HandoffParse {
  const errors: string[] = [];
  const { symbol, side, baseUnits, maxSlippageBps, note } = input;
  if (typeof symbol !== "string" || pinnedPhoenixMarket(symbol) === null)
    errors.push("symbol must be a pinned Phoenix market (SOL, BTC or ETH)");
  if (side !== "long" && side !== "short") errors.push('side must be "long" or "short"');
  if (
    typeof baseUnits !== "number" ||
    !Number.isFinite(baseUnits) ||
    baseUnits <= 0 ||
    baseUnits > MAX_BASE_UNITS
  )
    errors.push("size must be a positive number");
  const maxBps = DEFAULT_TICKET_LIMITS.maxSlippageBps;
  if (
    typeof maxSlippageBps !== "number" ||
    !Number.isInteger(maxSlippageBps) ||
    maxSlippageBps < 1 ||
    maxSlippageBps > maxBps
  )
    errors.push(`slippage must be a whole number of bps from 1 to ${maxBps}`);
  if (note !== undefined && note !== "") {
    if (typeof note !== "string") errors.push("note must be text");
    else if (note.length > HANDOFF_NOTE_MAX)
      errors.push(`note must be at most ${HANDOFF_NOTE_MAX} characters`);
    // Control (Cc) and format (Cf: bidi overrides/isolates U+202A–U+202E, U+2066–U+2069, marks
    // U+200E/U+200F, zero-width chars) characters, line/paragraph separators, lone surrogates, markup.
    else if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}<>]/u.test(note))
      errors.push("note must be plain text (no markup, control or format characters)");
  }
  if (errors.length > 0) return { ok: false, errors };
  const request: HandoffRequest = {
    symbol: symbol as string,
    side: side as TicketSide,
    baseUnits: baseUnits as number,
    maxSlippageBps: maxSlippageBps as number,
    ...(typeof note === "string" && note !== "" ? { note } : {}),
  };
  return { ok: true, request };
}

/** Parse `?symbol=&side=&size=&slippage=&note=`; every other parameter is ignored. */
export function parseHandoffParams(p: ParamsLike): HandoffParse {
  const size = p.get("size");
  const slip = p.get("slippage");
  const note = p.get("note");
  const r = validateHandoff({
    symbol: p.get("symbol"),
    side: p.get("side"),
    baseUnits:
      size !== null && size.length <= SIZE_MAX_CHARS && DECIMAL.test(size.trim()) ? Number(size) : Number.NaN,
    maxSlippageBps: slip === null ? Number.NaN : INTEGER.test(slip.trim()) ? Number(slip) : Number.NaN,
    ...(note === null ? {} : { note }),
  });
  return r;
}

// Pinned Phoenix market metadata (source and date in venue-phoenix markets.ts). The SDK-free
// subpath, so the browser bundle does not pull in the Rise SDK.
import { checkQuoteLimits, type TicketFailure, type TicketLimits } from "./state.js";

export {
  matchesPinnedMarket,
  PHOENIX_MARKETS,
  type PinnedPhoenixMarket,
  pinnedPhoenixMarket,
} from "@edge-desk/venue-phoenix/markets";

/**
 * Size and price sanity for Phoenix orders, shared by the MCP prepare_ticket path and the web
 * /api/ticket/phoenix route (audit A-1).
 *
 * Mark and oracle price both come from the same Phoenix REST stats response, so comparing them
 * catches a venue bug (one feed stuck or mis-scaled) but not a compromised or spoofed API, which
 * can send a wrong mark and a matching wrong oracle. The control against that is the hard
 * per-symbol size cap below, which uses no live price at all.
 */

/**
 * Conservative per-symbol price floors, USD: well below any price seen for these markets (BTC,
 * ETH and SOL traded far above them in 2025–2026). The size cap is the notional limit divided by
 * the floor, so a fake low mark cannot buy a size worth more than limit × (real price / floor).
 * Changing a floor is signing-relevant: review it like the pinned market table.
 */
export const PHOENIX_FLOOR_PRICE_USD: Readonly<Record<string, number>> = Object.freeze({
  BTC: 10_000,
  ETH: 500,
  SOL: 20,
});

/** Notional the hard size caps are derived from: the $100 demo ticket limit. */
export const PHOENIX_HARD_CAP_NOTIONAL_USD = 100;

/**
 * Hard per-symbol maximum order size, base units ($100 / floor): BTC 0.01, ETH 0.2, SOL 5.
 * A lower TICKET_MAX_NOTIONAL_USD lowers the effective cap; nothing raises it above these.
 */
export const PHOENIX_HARD_MAX_BASE_UNITS: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(
    Object.entries(PHOENIX_FLOOR_PRICE_USD).map(([s, floor]) => [s, PHOENIX_HARD_CAP_NOTIONAL_USD / floor]),
  ),
);

/** Largest accepted |mark − oracle| / oracle. */
export const PHOENIX_MAX_MARK_ORACLE_DIVERGENCE = 0.02;

/** Float tolerance so a size exactly at the cap is not refused by rounding. */
const REL_EPS = 1e-9;

/** Effective max size for `symbol` under `limits`, or null when the symbol has no floor (refuse). */
export function phoenixMaxBaseUnits(
  symbol: string,
  limits: Pick<TicketLimits, "maxNotionalUsd">,
): number | null {
  if (!Object.hasOwn(PHOENIX_FLOOR_PRICE_USD, symbol)) return null;
  const floor = PHOENIX_FLOOR_PRICE_USD[symbol] as number;
  const hard = PHOENIX_HARD_MAX_BASE_UNITS[symbol] as number;
  const byLimit = limits.maxNotionalUsd / floor;
  return Number.isFinite(byLimit) && byLimit > 0 ? Math.min(hard, byLimit) : 0;
}

/** Refuses a size above the price-independent cap for its symbol; null when it passes. */
export function checkPhoenixSize(
  symbol: string,
  baseUnits: number,
  limits: Pick<TicketLimits, "maxNotionalUsd">,
): TicketFailure | null {
  const max = phoenixMaxBaseUnits(symbol, limits);
  if (max === null) {
    return { code: "over-limit", message: `No size cap is pinned for Phoenix market ${symbol}.` };
  }
  if (!(typeof baseUnits === "number" && Number.isFinite(baseUnits) && baseUnits > 0)) {
    return { code: "invalid-input", message: "Order size must be a positive number." };
  }
  if (baseUnits > max * (1 + REL_EPS)) {
    return {
      code: "over-limit",
      message: `Order size ${baseUnits} ${symbol} is above the ${max} ${symbol} cap (limit / $${PHOENIX_FLOOR_PRICE_USD[symbol]} floor price).`,
    };
  }
  return null;
}

/** The summary fields {@link checkPhoenixQuote} reads (a subset of venue-phoenix's MarketOrderSummary). */
export interface PhoenixQuoteFields {
  symbol: string;
  side: "long" | "short";
  baseUnits: number;
  markPriceUsd: number;
  worstPriceUsd: number;
  oraclePriceUsd?: number;
  maxSlippageBps: number;
  builtAt: string;
  expiresAt: string;
}

/**
 * Worst-case notional: size × the adverse price limit (long) or × max(mark, oracle, worst) for a
 * short, whose worst price is below mark, so a mark set too low cannot shrink the notional.
 */
export function phoenixQuoteNotionalUsd(
  s: Pick<PhoenixQuoteFields, "side" | "baseUnits" | "markPriceUsd" | "worstPriceUsd" | "oraclePriceUsd">,
): number {
  const oracle = s.side === "short" && typeof s.oraclePriceUsd === "number" ? s.oraclePriceUsd : 0;
  return s.baseUnits * Math.max(s.markPriceUsd, s.worstPriceUsd, oracle);
}

/**
 * All limit checks for a built Phoenix order; null when it passes. In order: the hard size cap,
 * the mark/oracle sanity check, then {@link checkQuoteLimits} on {@link phoenixQuoteNotionalUsd}.
 */
export function checkPhoenixQuote(s: PhoenixQuoteFields, limits: TicketLimits): TicketFailure | null {
  const size = checkPhoenixSize(s.symbol, s.baseUnits, limits);
  if (size) return size;
  const oracle = s.oraclePriceUsd;
  if (typeof oracle !== "number" || !Number.isFinite(oracle) || oracle <= 0) {
    return {
      code: "price-check",
      message: "Phoenix oracle price is missing or not positive; order refused.",
    };
  }
  if (!(Number.isFinite(s.markPriceUsd) && s.markPriceUsd > 0)) {
    return { code: "price-check", message: "Phoenix mark price is missing or not positive; order refused." };
  }
  const divergence = Math.abs(s.markPriceUsd - oracle) / oracle;
  if (!(divergence <= PHOENIX_MAX_MARK_ORACLE_DIVERGENCE)) {
    return {
      code: "price-check",
      message: `Phoenix mark ${s.markPriceUsd} differs from oracle ${oracle} by ${(divergence * 100).toFixed(2)} %, above the ${PHOENIX_MAX_MARK_ORACLE_DIVERGENCE * 100} % bound; order refused.`,
    };
  }
  return checkQuoteLimits(
    {
      notionalUsd: phoenixQuoteNotionalUsd(s),
      maxSlippageBps: s.maxSlippageBps,
      builtAtMs: Date.parse(s.builtAt),
      expiresAtMs: Date.parse(s.expiresAt),
    },
    limits,
  );
}

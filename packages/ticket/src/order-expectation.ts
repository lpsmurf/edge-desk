import type { TicketRequest } from "./state.js";
import { type ExpectedMarketOrder, TxCheckError } from "./verify-tx.js";

/**
 * Turn a server order summary into what {@link verifyOrderTx} must find in the bytes, after
 * checking the summary against the request the user made (spec 004, SC-003). Run on the server
 * before returning a ticket and in the browser before the wallet prompt: the browser does not
 * trust the summary either, so side, market symbol, size and slippage must match the user's own
 * request, and the tick price limit must be the displayed worst price inside the slippage bound.
 * Pure and SDK-free. Throws {@link TxCheckError} "order-params".
 */

/** The summary fields this check reads (a subset of venue-phoenix's MarketOrderSummary). */
export interface OrderSummaryFields {
  symbol: string;
  side: "long" | "short";
  baseUnits: number;
  baseLots: string;
  markPriceUsd: number;
  worstPriceUsd: number;
  maxSlippageBps: number;
  priceInTicks: string;
  tickSize: number;
  baseLotsDecimals: number;
  marketAccount: string;
  recentBlockhash: string;
  flight: boolean;
}

/** Phoenix quote lots per USD (rise QUOTE_LOTS_PER_USD). */
const QUOTE_LOTS_PER_USD = 1_000_000;
/** Float tolerance for USD/unit comparisons; the exact checks are on lots and ticks. */
const REL_EPS = 1e-9;

const near = (a: number, b: number) => Math.abs(a - b) <= REL_EPS * Math.max(Math.abs(a), Math.abs(b));
const intString = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d{0,19}$/.test(v);
const positive = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;

export function expectedOrderFromSummary(
  s: OrderSummaryFields,
  request: TicketRequest,
): { order: ExpectedMarketOrder; recentBlockhash: string } {
  const bad = () => new TxCheckError("order-params");
  if (s.symbol !== request.symbol || s.side !== request.side || s.flight !== false) throw bad();
  if (
    !Number.isInteger(s.maxSlippageBps) ||
    s.maxSlippageBps < 1 ||
    s.maxSlippageBps > request.maxSlippageBps
  ) {
    throw bad();
  }
  if (!intString(s.baseLots) || !intString(s.priceInTicks)) throw bad();
  if (!Number.isInteger(s.baseLotsDecimals) || Math.abs(s.baseLotsDecimals) > 18) throw bad();
  if (!positive(s.tickSize) || !positive(s.markPriceUsd) || !positive(s.worstPriceUsd)) throw bad();
  if (typeof s.marketAccount !== "string" || s.marketAccount.length === 0) throw bad();

  // Size: the lots are the displayed size, rounded down from (never above) the requested size.
  const scale = 10 ** s.baseLotsDecimals;
  const units = Number(s.baseLots) / scale;
  if (!near(units, s.baseUnits) || units > request.baseUnits * (1 + REL_EPS)) throw bad();

  // Price: the ticks are the displayed worst price, and that is inside the slippage bound.
  const worst = (Number(s.priceInTicks) * s.tickSize * scale) / QUOTE_LOTS_PER_USD;
  if (!near(worst, s.worstPriceUsd)) throw bad();
  const bps = s.maxSlippageBps / 10_000;
  const inBound =
    s.side === "long"
      ? worst <= s.markPriceUsd * (1 + bps) * (1 + REL_EPS)
      : worst >= s.markPriceUsd * (1 - bps) * (1 - REL_EPS);
  if (!inBound) throw bad();

  return {
    order: {
      side: s.side,
      baseLots: s.baseLots,
      priceInTicks: s.priceInTicks,
      marketAccount: s.marketAccount,
    },
    recentBlockhash: s.recentBlockhash,
  };
}

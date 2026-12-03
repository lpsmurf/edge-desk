// Re-check a World order ticket against a fresh order book before the user submits it (spec 012 T003).
// Pure: no I/O, no clock (the caller passes nowMs). Structural ticket type so core never imports ticket.

import { asksFor, walkBook, walkBookWhole } from "./depth.js";
import type { TopOfBookWithTs } from "./evaluate.js";

/** Structural subset of packages/ticket's WorldOrderTicket. */
export interface WorldCheckTicket {
  side: "yes" | "no";
  /** Integer string, atomic USDC (1e-6). */
  sizeAtomicUsdc: string;
  maxAvgPrice: number;
  expiresAtMs: number;
  minNetEdge: number;
}

export interface WorldCheckFresh {
  book: TopOfBookWithTs;
  /** When the agent read the fresh book. */
  readAtMs: number;
  /** Fair probability of the ticket's side, from a fresh reference. */
  fairSide: number;
  /** All fees per contract at the fresh price. */
  feesPerContract: number;
  /** The market allows fractional contracts (World `fractionalTradingEnabled`). */
  fractionalTrading: boolean;
}

export type WorldCheckResult =
  | { ok: true; avgPrice: number; contracts: number; netEdgePerContract: number }
  | { ok: false; reason: string };

/** A re-check book older than this is refused (spec 011 near-close World limit). */
export const WORLD_CHECK_MAX_BOOK_AGE_MS = 30_000;

/**
 * Refuses, in order: expired ticket → stale book (older of read time and either side's ts) → no ask on
 * the ticket side → stake buys no whole contract → book too thin for the ticket size → average price above the ticket's max → net edge
 * (fairSide − avgPrice − fees) below the ticket's minimum.
 */
export function checkWorldOrder(
  ticket: WorldCheckTicket,
  fresh: WorldCheckFresh,
  nowMs: number,
): WorldCheckResult {
  const refuse = (reason: string): WorldCheckResult => ({ ok: false, reason });
  if (!(nowMs < ticket.expiresAtMs)) return refuse("expired: ticket is past its expiry");

  const ts = [fresh.book.yes?.tsSec, fresh.book.no?.tsSec]
    .filter((t): t is number => typeof t === "number")
    .map((t) => t * 1000);
  const oldestMs = Math.min(fresh.readAtMs, ...ts);
  const ageMs = nowMs - oldestMs;
  if (!Number.isFinite(ageMs) || ageMs > WORLD_CHECK_MAX_BOOK_AGE_MS) {
    return refuse(`stale: fresh book is ${ageMs} ms old, limit ${WORLD_CHECK_MAX_BOOK_AGE_MS} ms`);
  }

  const asks = asksFor(ticket.side, fresh.book);
  if (asks.length === 0) return refuse(`no ask on the ${ticket.side.toUpperCase()} side`);

  if (!/^[0-9]{1,15}$/.test(ticket.sizeAtomicUsdc)) return refuse("ticket size is not an integer");
  // The exact ticket size: that is what PayBox spends. No +1 atomic unit, which could buy one more
  // contract than the size affords at an exact boundary. walkBookWhole's relative tolerance (1e-9 of
  // the stake, far below one atomic unit) absorbs float noise such as 0.3 / 0.1 = 2.9999….
  const stakeUsd = Number(ticket.sizeAtomicUsdc) / 1e6;
  const fill = fresh.fractionalTrading ? walkBook(asks, stakeUsd) : walkBookWhole(asks, stakeUsd);
  if (fill.avgPrice === null || fill.contracts === 0) {
    return refuse("price moved: the ticket's stake no longer buys one whole contract");
  }
  // PayBox spends the whole ticket size, so the book must absorb it: leftover of one contract's cost
  // (or more) at the dearest ask means the walk stopped at the book, not the size.
  // PayBox spends the whole ticket size, so the visible book must cover it: fully for fractional
  // markets (within one atomic unit), and to within less than one contract for whole-contract markets.
  const dearest = Math.max(...asks.filter((l) => l.qty > 0).map((l) => l.price));
  const allowedUnfilled = fresh.fractionalTrading ? 1e-6 : dearest - 1e-9 * Math.max(1, stakeUsd);
  if (fresh.fractionalTrading ? fill.unfilledUsd > allowedUnfilled : fill.unfilledUsd >= allowedUnfilled) {
    return refuse(
      `book too thin for ticket size: fills ${fill.filledUsd.toFixed(6)} of ${stakeUsd.toFixed(6)} USDC`,
    );
  }
  if (fill.avgPrice > ticket.maxAvgPrice) {
    return refuse(
      `price moved: average price ${fill.avgPrice.toFixed(4)} above max ${ticket.maxAvgPrice.toFixed(4)}`,
    );
  }

  const netEdgePerContract = fresh.fairSide - fill.avgPrice - fresh.feesPerContract;
  if (!(netEdgePerContract >= ticket.minNetEdge)) {
    return refuse(
      `edge gone: net edge ${netEdgePerContract.toFixed(4)} below minimum ${ticket.minNetEdge.toFixed(4)}`,
    );
  }
  return { ok: true, avgPrice: fill.avgPrice, contracts: fill.contracts, netEdgePerContract };
}

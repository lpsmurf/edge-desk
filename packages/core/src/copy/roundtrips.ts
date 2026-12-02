/**
 * Round-trip reconstruction from perp fills (spec 008, FR-002).
 *
 * Per symbol, positions are tracked as a FIFO queue of open lots. A round trip opens when the
 * position goes from 0 to non-zero and closes when it returns to 0. A fill that flips the
 * position (e.g. long 1, sell 3) is split into a closing part and a new opening part; its fee is
 * split pro rata by quantity. Partial closes realize PnL against the oldest lots first.
 */

export interface Fill {
  /** Unix ms */
  ts: number;
  symbol: string;
  side: "buy" | "sell";
  /** Base-asset quantity, > 0 */
  baseQty: number;
  priceUsd: number;
  /** Fee paid on this fill in USD, >= 0 */
  feeUsd: number;
  isLiquidation: boolean;
  tradeId: string;
}

export type Direction = "long" | "short";

/**
 * One FIFO-matched lot piece of a round trip: opened at `openOffsetMs` and closed at
 * `closeOffsetMs` (both relative to the trip's openTs), with entry notional `notionalUsd`.
 * Lets the skill control replay scale-ins and partial closes with their real timing and size.
 */
export interface Segment {
  openOffsetMs: number;
  closeOffsetMs: number;
  notionalUsd: number;
}

export interface RoundTrip {
  symbol: string;
  direction: Direction;
  openTs: number;
  closeTs: number;
  holdMs: number;
  /** Sum of entry notional (qty × price of every opening fill, scale-ins included) */
  notionalUsd: number;
  entryVwap: number;
  exitVwap: number;
  /** Realized PnL before fees */
  pnlUsd: number;
  feesUsd: number;
  /** pnlUsd − feesUsd */
  netPnlUsd: number;
  /** true when any closing fill was a liquidation */
  liquidated: boolean;
  /** FIFO-matched lot pieces; their notionals sum to notionalUsd */
  segments: Segment[];
}

/** A position still open after the last fill. */
export interface OpenPosition {
  symbol: string;
  direction: Direction;
  openTs: number;
  /** Remaining base quantity, > 0 */
  baseQty: number;
  /** VWAP of the remaining FIFO lots */
  entryVwap: number;
  /** baseQty × entryVwap */
  notionalUsd: number;
  /** PnL already realized by partial closes, before fees */
  realizedPnlUsd: number;
  /** Fees paid so far in this trip (opening and partial closes) */
  feesUsd: number;
}

export interface RoundTripResult {
  /** Closed trips, ordered by closeTs */
  trips: RoundTrip[];
  /** Open positions at the end, ordered by symbol */
  open: OpenPosition[];
}

interface Lot {
  qty: number;
  price: number;
  ts: number;
}

interface TripState {
  direction: Direction;
  openTs: number;
  lots: Lot[];
  entryQty: number;
  entryNotional: number;
  exitQty: number;
  exitNotional: number;
  pnl: number;
  fees: number;
  liquidated: boolean;
  segments: Segment[];
}

/** Quantities within this relative tolerance of zero count as a flat position (float noise). */
const QTY_EPS = 1e-9;

function validate(f: Fill): void {
  const bad = (what: string) => new RangeError(`buildRoundTrips: fill ${f.tradeId} ${what}`);
  if (!Number.isFinite(f.ts)) throw bad("ts must be finite");
  if (f.side !== "buy" && f.side !== "sell") throw bad("side must be buy or sell");
  if (!Number.isFinite(f.baseQty) || f.baseQty <= 0) throw bad("baseQty must be finite and > 0");
  if (!Number.isFinite(f.priceUsd) || f.priceUsd <= 0) throw bad("priceUsd must be finite and > 0");
  if (!Number.isFinite(f.feeUsd) || f.feeUsd < 0) throw bad("feeUsd must be finite and >= 0");
}

function lotQty(lots: Lot[]): number {
  let q = 0;
  for (const l of lots) q += l.qty;
  return q;
}

function openTrip(f: Fill, qty: number, fee: number): TripState {
  return {
    direction: f.side === "buy" ? "long" : "short",
    openTs: f.ts,
    lots: [{ qty, price: f.priceUsd, ts: f.ts }],
    entryQty: qty,
    entryNotional: qty * f.priceUsd,
    exitQty: 0,
    exitNotional: 0,
    pnl: 0,
    fees: fee,
    liquidated: false,
    segments: [],
  };
}

function finish(symbol: string, s: TripState, closeTs: number): RoundTrip {
  return {
    symbol,
    direction: s.direction,
    openTs: s.openTs,
    closeTs,
    holdMs: closeTs - s.openTs,
    notionalUsd: s.entryNotional,
    entryVwap: s.entryNotional / s.entryQty,
    exitVwap: s.exitNotional / s.exitQty,
    pnlUsd: s.pnl,
    feesUsd: s.fees,
    netPnlUsd: s.pnl - s.fees,
    liquidated: s.liquidated,
    segments: s.segments,
  };
}

/**
 * Rebuild closed round trips and remaining open positions from fills (any order; sorted by ts,
 * ties keep input order). Throws RangeError on malformed fills.
 */
export function buildRoundTrips(fills: readonly Fill[]): RoundTripResult {
  for (const f of fills) validate(f);
  const sorted = fills.map((f, i) => ({ f, i })).sort((a, b) => a.f.ts - b.f.ts || a.i - b.i);

  const state = new Map<string, TripState>();
  const trips: RoundTrip[] = [];

  for (const { f } of sorted) {
    let s = state.get(f.symbol);
    if (!s) {
      state.set(f.symbol, openTrip(f, f.baseQty, f.feeUsd));
      continue;
    }
    const adds = (s.direction === "long") === (f.side === "buy");
    if (adds) {
      s.lots.push({ qty: f.baseQty, price: f.priceUsd, ts: f.ts });
      s.entryQty += f.baseQty;
      s.entryNotional += f.baseQty * f.priceUsd;
      s.fees += f.feeUsd;
      continue;
    }

    // Reducing fill: close FIFO lots, then open the remainder (if any) as a new trip.
    const held = lotQty(s.lots);
    const tol = QTY_EPS * Math.max(held, f.baseQty);
    const closeQty = Math.min(f.baseQty, held);
    const sign = s.direction === "long" ? 1 : -1;
    let toClose = closeQty;
    while (toClose > 0 && s.lots.length > 0) {
      const lot = s.lots[0] as Lot;
      const take = Math.min(lot.qty, toClose);
      s.pnl += sign * take * (f.priceUsd - lot.price);
      s.segments.push({
        openOffsetMs: lot.ts - s.openTs,
        closeOffsetMs: f.ts - s.openTs,
        notionalUsd: take * lot.price,
      });
      lot.qty -= take;
      toClose -= take;
      if (lot.qty <= tol) s.lots.shift();
    }
    const closeShare = closeQty / f.baseQty;
    s.exitQty += closeQty;
    s.exitNotional += closeQty * f.priceUsd;
    s.fees += f.feeUsd * closeShare;
    if (f.isLiquidation) s.liquidated = true;

    const remainder = f.baseQty - closeQty;
    if (lotQty(s.lots) <= tol) {
      trips.push(finish(f.symbol, s, f.ts));
      state.delete(f.symbol);
      if (remainder > tol) {
        s = openTrip(f, remainder, f.feeUsd * (1 - closeShare));
        state.set(f.symbol, s);
      }
    }
  }

  const open: OpenPosition[] = [...state.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([symbol, s]) => {
      const qty = lotQty(s.lots);
      let notional = 0;
      for (const l of s.lots) notional += l.qty * l.price;
      return {
        symbol,
        direction: s.direction,
        openTs: s.openTs,
        baseQty: qty,
        entryVwap: notional / qty,
        notionalUsd: notional,
        realizedPnlUsd: s.pnl,
        feesUsd: s.fees,
      };
    });

  trips.sort((a, b) => a.closeTs - b.closeTs);
  return { trips, open };
}

// Order-book depth walk for the buy side (spec 011 T003). Pure: no I/O.
// World's `world_orderbook` is top of book only (plan.md "Verified shapes"), so in practice the
// book has one level per side and anything beyond `askQty` is reported unfillable.

export interface BookLevel {
  /** price per contract in cash, in (0, 1] */
  price: number;
  /** size in contracts, >= 0 */
  qty: number;
}

export interface FillResult {
  requestedUsd: number;
  filledUsd: number;
  contracts: number;
  /** filledUsd / contracts; null when nothing filled */
  avgPrice: number | null;
  unfilledUsd: number;
  levelsUsed: number;
  /** true when the stake, not the book, was the limit (the book could absorb the whole stake) */
  complete: boolean;
}

export interface TopOfBookSide {
  ask: number | null;
  askQty: number | null;
}

export interface TopOfBook {
  yes: TopOfBookSide | null;
  no: TopOfBookSide | null;
}

/** Relative tolerance so float error never turns "spent the whole book" into an unfilled cent. */
const REL_EPS = 1e-9;

function checkInputs(fn: string, asks: readonly BookLevel[], stakeUsd: number): void {
  if (!Number.isFinite(stakeUsd) || stakeUsd < 0) {
    throw new RangeError(`${fn}: stakeUsd must be finite and >= 0, got ${stakeUsd}`);
  }
  for (const [i, l] of asks.entries()) {
    if (!Number.isFinite(l.price) || l.price <= 0 || l.price > 1) {
      throw new RangeError(`${fn}: level ${i} price must be finite and in (0, 1], got ${l.price}`);
    }
    if (!Number.isFinite(l.qty) || l.qty < 0) {
      throw new RangeError(`${fn}: level ${i} qty must be finite and >= 0, got ${l.qty}`);
    }
  }
}

function walk(fn: string, asks: readonly BookLevel[], stakeUsd: number, whole: boolean): FillResult {
  checkInputs(fn, asks, stakeUsd);
  const tol = REL_EPS * Math.max(1, stakeUsd);
  const sorted = [...asks].sort((a, b) => a.price - b.price);
  let remaining = stakeUsd;
  let filled = 0;
  let contracts = 0;
  let levelsUsed = 0;
  // set when the stake (not the book) stopped the walk
  let stakeBound = stakeUsd <= tol;

  for (const level of sorted) {
    if (remaining <= tol) {
      stakeBound = true;
      break;
    }
    if (level.qty === 0) continue;
    const affordable = remaining / level.price;
    // size this level can supply: whole mode drops a fractional remainder of qty
    const cap = whole ? Math.floor(level.qty * (1 + REL_EPS)) : level.qty;
    let take: number;
    if (whole) {
      take = Math.min(cap, Math.floor(affordable * (1 + REL_EPS)));
      if (take * level.price > remaining + tol) take -= 1;
    } else {
      take = cap * level.price <= remaining + tol ? cap : affordable;
    }
    if (take > 0) {
      const cost = take * level.price;
      filled += cost;
      contracts += take;
      remaining = Math.max(0, remaining - cost);
      levelsUsed += 1;
    }
    if (take < cap) {
      // the level still had size, so the stake ran out first; later levels are no cheaper
      stakeBound = true;
      break;
    }
  }
  if (remaining <= tol) stakeBound = true;

  const filledUsd = Math.min(filled, stakeUsd);
  return {
    requestedUsd: stakeUsd,
    filledUsd,
    contracts,
    avgPrice: contracts > 0 ? filled / contracts : null,
    unfilledUsd: remaining <= tol ? 0 : stakeUsd - filledUsd,
    levelsUsed,
    complete: stakeBound,
  };
}

/**
 * Spend up to `stakeUsd` buying from `asks`, cheapest first. Fractional contracts allowed on the
 * last level. Throws RangeError on malformed input (programmer error; callers validate upstream).
 */
export function walkBook(asks: readonly BookLevel[], stakeUsd: number): FillResult {
  return walk("walkBook", asks, stakeUsd, false);
}

/**
 * Like walkBook but buys whole contracts only (World markets can disable fractional trading).
 * `complete` is true when the book was not the limit, i.e. the leftover stake cannot buy one more
 * whole contract; that leftover is still reported in `unfilledUsd`.
 */
export function walkBookWhole(asks: readonly BookLevel[], stakeUsd: number): FillResult {
  return walk("walkBookWhole", asks, stakeUsd, true);
}

/**
 * The single top-of-book ask for one outcome, or [] when there is none.
 * We do not synthesize NO asks from YES bids (or vice versa): World quotes each outcome token
 * separately, so a YES bid is not an executable NO ask and pretending otherwise would overstate depth.
 */
export function asksFor(side: "yes" | "no", book: TopOfBook): BookLevel[] {
  const s = book[side];
  if (s === null || s.ask === null || s.askQty === null || s.askQty === 0) return [];
  return [{ price: s.ask, qty: s.askQty }];
}

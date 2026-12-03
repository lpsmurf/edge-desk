// Evaluate one World market read through World's MCP against a Phoenix reference (spec 011 T004).
// Pure: no I/O, no clock (the caller passes nowMs). Structural input so core never imports venue-world.

import { asksFor, type FillResult, walkBook, walkBookWhole } from "./depth.js";
import { feeBreakdown } from "./fees.js";
import { FRESHNESS_LIMITS_MS } from "./freshness.js";
import { sizePosition } from "./kelly.js";
import type { FeeBreakdown } from "./types.js";
import { fairYes } from "./updown.js";

export interface WorldBookSideWithTs {
  bid: number | null;
  ask: number | null;
  bidQty: number | null;
  askQty: number | null;
  tsSec: number;
}

export interface TopOfBookWithTs {
  yes: WorldBookSideWithTs | null;
  no: WorldBookSideWithTs | null;
}

/** Structural subset of venue-world's WorldMarketSnapshot. */
export interface WorldEvalMarket {
  ticker: string;
  kind: "updown" | "barrier-low" | "barrier-high" | "unsupported";
  unsupportedReason?: string;
  status: string;
  openPriceUsd?: number;
  closeTimeSec: number;
  twapSeconds?: number;
  /** Unix seconds; a market is not actionable before it opens (its open price may be a placeholder). */
  openTimeSec?: number;
  fractionalTrading: boolean;
  book: TopOfBookWithTs;
  readAtMs: number;
  source: string;
}

export interface PhoenixReference {
  spotUsd: number;
  sigmaAnnual: number;
  readAtMs: number;
  source: string;
  /** Phoenix 1m close of the minute ending at the market's open time, when within the candle lookback. */
  openRefUsd?: number;
}

export interface EvaluateParams {
  stakeUsd: number;
  nowMs: number;
  /** Bankroll for Kelly sizing. Default: stakeUsd (Kelly then sizes within the stake). */
  bankrollUsd?: number;
  /** Kelly multiplier. Default 0.25. */
  kellyFraction?: number;
  /** Minimum net edge per contract for an edge verdict. Default 0.02. */
  minNetEdge?: number;
  /** World protocol fee per contract; undefined = 0 and listed as unverified. */
  protocolFeePerContract?: number;
  /** Platform fee scale 0–999. Default 0: orders via PayBox carry no Edge Desk fee. */
  platformFeeScale?: number;
}

export type EvaluationVerdict =
  | "edge-yes"
  | "edge-no"
  | "no-edge"
  | "stale"
  | "not-actionable"
  | "unsupported"
  | "no-liquidity";

export interface SideEval {
  fill: FillResult;
  /** price the fees and edge are computed at: fill.avgPrice, or the top ask when not one whole contract fits */
  price: number;
  fees: FeeBreakdown;
  /** fair probability of this side − price − fees.total */
  netEdgePerContract: number;
  /** netEdgePerContract × fill.contracts */
  netEdgeUsd: number;
}

export interface EvaluationInput {
  name: string;
  value: number;
  source: string;
  ageMs: number;
}

export interface Evaluation {
  ticker: string;
  verdict: EvaluationVerdict;
  reasons: string[];
  fair: {
    yes: number;
    no: number;
    method: "updown-lognormal-twap";
    inputs: { S: number; K: number; tauSec: number; sigmaAnnual: number; twapSec: number };
  } | null;
  sides: { yes: SideEval | null; no: SideEval | null };
  best: "yes" | "no" | null;
  suggestedStakeUsd: number;
  inputs: EvaluationInput[];
  assumptions: string[];
}

const DEFAULT_MIN_NET_EDGE = 0.02;
const DEFAULT_KELLY_FRACTION = 0.25;
/** World freshness limits (spec 011 FR-007). */
const WORLD_LIMIT_NEAR_MS = 30_000;
const WORLD_LIMIT_FAR_MS = 300_000;
const NEAR_CLOSE_SEC = 3600;

function bookTsMs(book: TopOfBookWithTs): number | null {
  const ts = [book.yes?.tsSec, book.no?.tsSec].filter((t): t is number => typeof t === "number");
  // Oldest side: a fresh quote on one side must never make a stale quote on the other look fresh.
  return ts.length > 0 ? Math.min(...ts) * 1000 : null;
}

/**
 * Re-check, at a later time, that World data already evaluated is still usable (spec 012 prepare):
 * market active and not past close, outside the settlement TWAP window, and World data (older of
 * read_at and either side's book ts) within the same limit as evaluateWorldMarket's freshness step.
 * Returns the refusal reason, or null when still fresh.
 */
export function worldDataStaleReason(
  m: Pick<WorldEvalMarket, "status" | "closeTimeSec" | "twapSeconds" | "book" | "readAtMs">,
  nowMs: number,
): string | null {
  const closeMs = m.closeTimeSec * 1000;
  if (m.status !== "active") return `market status is "${m.status}", not active`;
  if (!(nowMs < closeMs)) return "market is past its close time";
  const tauSec = (closeMs - nowMs) / 1000;
  const twapSec = m.twapSeconds ?? Number.NaN;
  if (!(Number.isInteger(twapSec) && twapSec > 0)) return "missing input: settlement TWAP window";
  if (tauSec <= twapSec) return `inside settlement window: ${tauSec} s left, TWAP ${twapSec} s`;
  const bookTs = bookTsMs(m.book);
  const worldTsMs = bookTs === null ? m.readAtMs : Math.min(m.readAtMs, bookTs);
  const worldLimit = tauSec <= NEAR_CLOSE_SEC ? WORLD_LIMIT_NEAR_MS : WORLD_LIMIT_FAR_MS;
  const worldAge = nowMs - worldTsMs;
  if (!(worldAge <= worldLimit)) return `World data is ${worldAge} ms old, limit ${worldLimit} ms`;
  return null;
}

function evalSide(
  side: "yes" | "no",
  m: WorldEvalMarket,
  fairSide: number,
  p: EvaluateParams,
  platformFeeScale: number,
): SideEval | null {
  const asks = asksFor(side, m.book);
  const top = asks[0];
  if (top === undefined) return null;
  const fill = m.fractionalTrading ? walkBook(asks, p.stakeUsd) : walkBookWhole(asks, p.stakeUsd);
  // A side where not even one contract fills is not executable: it must never win the verdict.
  if (!(fill.contracts > 0)) return null;
  const price = fill.avgPrice ?? top.price;
  const fees = feeBreakdown({ price, platformFeeScale, protocolFeePerContract: p.protocolFeePerContract });
  const netEdgePerContract = fairSide - price - fees.total;
  return { fill, price, fees, netEdgePerContract, netEdgeUsd: netEdgePerContract * fill.contracts };
}

/**
 * Fair value, depth-walked fill, fees, net edge and a Kelly stake for one World market.
 * Verdict rules (spec 011 T004), in order: unsupported kind → closed/expired → inside the
 * settlement TWAP window → stale (World book or Phoenix; numbers still returned for display)
 * → no liquidity → edge-yes / edge-no / no-edge. suggestedStakeUsd is 0 unless the verdict is an edge.
 */
export function evaluateWorldMarket(
  m: WorldEvalMarket,
  ref: PhoenixReference,
  p: EvaluateParams,
): Evaluation {
  const { nowMs } = p;
  const minNetEdge = p.minNetEdge ?? DEFAULT_MIN_NET_EDGE;
  const platformFeeScale = p.platformFeeScale ?? 0;
  // No silent default: a missing settlement window could let a ticket through inside it.
  const twapSec = m.twapSeconds ?? Number.NaN;
  const assumptions: string[] = [
    `World book is top of book only; anything beyond the top ask is unfillable`,
    m.fractionalTrading
      ? "fractional contracts allowed"
      : "whole contracts only (fractional trading disabled)",
    `platform fee scale ${platformFeeScale}${p.platformFeeScale === undefined ? " (default: PayBox orders carry no Edge Desk fee)" : ""}`,
  ];
  if (p.protocolFeePerContract === undefined) {
    assumptions.push("World protocol fee unverified: assumed 0 per contract");
  }
  if (p.bankrollUsd === undefined) assumptions.push("no bankroll given: Kelly sizes against the stake");

  const bookTs = bookTsMs(m.book);
  const worldTsMs = bookTs === null ? m.readAtMs : Math.min(m.readAtMs, bookTs);
  const inputs: EvaluationInput[] = [];
  if (bookTs !== null) {
    inputs.push({
      name: "World book ts",
      value: bookTs,
      source: `${m.source}, book ts`,
      ageMs: nowMs - bookTs,
    });
  }
  inputs.push({ name: "World read_at", value: m.readAtMs, source: m.source, ageMs: nowMs - m.readAtMs });
  for (const side of ["yes", "no"] as const) {
    const s = m.book[side];
    if (s?.ask != null) {
      inputs.push({
        name: `World ${side.toUpperCase()} ask`,
        value: s.ask,
        source: m.source,
        ageMs: nowMs - worldTsMs,
      });
    }
  }
  if (m.openPriceUsd !== undefined) {
    inputs.push({ name: "open price", value: m.openPriceUsd, source: m.source, ageMs: nowMs - m.readAtMs });
  }
  inputs.push({ name: "Phoenix spot", value: ref.spotUsd, source: ref.source, ageMs: nowMs - ref.readAtMs });
  inputs.push({
    name: "sigma (annual)",
    value: ref.sigmaAnnual,
    source: ref.source,
    ageMs: nowMs - ref.readAtMs,
  });

  const result = (verdict: EvaluationVerdict, reasons: string[], rest?: Partial<Evaluation>): Evaluation => ({
    ticker: m.ticker,
    verdict,
    reasons,
    fair: null,
    sides: { yes: null, no: null },
    best: null,
    suggestedStakeUsd: 0,
    inputs,
    assumptions,
    ...rest,
  });

  // 1. market types we can't price yet
  if (m.kind === "barrier-low" || m.kind === "barrier-high") {
    return result("unsupported", ["unsupported market type: barrier markets are priced in spec 013"]);
  }
  if (m.kind !== "updown") {
    return result("unsupported", [`unsupported market type: ${m.unsupportedReason ?? "unknown"}`]);
  }
  if (!(Number.isInteger(twapSec) && twapSec > 0)) {
    return result("not-actionable", ["missing input: settlement TWAP window"]);
  }

  // 2. closed or past close
  const closeMs = m.closeTimeSec * 1000;
  if (m.status !== "active") return result("not-actionable", [`market status is "${m.status}", not active`]);
  if (m.openTimeSec !== undefined && nowMs < m.openTimeSec * 1000) {
    return result("not-actionable", ["market has not opened yet: its open price is not final"]);
  }
  if (nowMs >= closeMs) return result("not-actionable", ["market is past its close time"]);

  // 3. inside the settlement TWAP window
  const tauSec = (closeMs - nowMs) / 1000;
  if (tauSec <= twapSec) {
    return result("not-actionable", [`inside settlement window: ${tauSec} s left, TWAP ${twapSec} s`]);
  }
  if (m.openPriceUsd === undefined) return result("not-actionable", ["missing input: open price"]);

  // 4. freshness
  const reasons: string[] = [];
  const worldLimit = tauSec <= NEAR_CLOSE_SEC ? WORLD_LIMIT_NEAR_MS : WORLD_LIMIT_FAR_MS;
  const worldAge = nowMs - worldTsMs;
  if (worldAge > worldLimit) {
    reasons.push(
      `stale World data: ${worldAge} ms old, limit ${worldLimit} ms (older of book ts and read_at)`,
    );
  }
  const phoenixAge = nowMs - ref.readAtMs;
  if (phoenixAge > FRESHNESS_LIMITS_MS.phoenix) {
    reasons.push(`stale reference: Phoenix ${phoenixAge} ms old, limit ${FRESHNESS_LIMITS_MS.phoenix} ms`);
  }
  const stale = reasons.length > 0;

  // 5. fair value
  const yes = fairYes({
    S: ref.spotUsd,
    K: m.openPriceUsd,
    tauSec,
    sigmaAnnual: ref.sigmaAnnual,
    twapSec,
  }).pYes;
  const fair: NonNullable<Evaluation["fair"]> = {
    yes,
    no: 1 - yes,
    method: "updown-lognormal-twap",
    inputs: { S: ref.spotUsd, K: m.openPriceUsd, tauSec, sigmaAnnual: ref.sigmaAnnual, twapSec },
  };

  // 6. sides
  const sides = {
    yes: evalSide("yes", m, fair.yes, p, platformFeeScale),
    no: evalSide("no", m, fair.no, p, platformFeeScale),
  };
  for (const s of ["yes", "no"] as const) {
    const unverified = sides[s]?.fees.unverified ?? [];
    if (unverified.length > 0) reasons.push(`${s.toUpperCase()} fees unverified: ${unverified.join(", ")}`);
  }
  if (sides.yes === null && sides.no === null) {
    reasons.unshift("no liquidity: no side can fill one contract");
    return result(stale ? "stale" : "no-liquidity", reasons, { fair, sides });
  }
  const best: "yes" | "no" =
    sides.no === null || (sides.yes !== null && sides.yes.netEdgePerContract >= sides.no.netEdgePerContract)
      ? "yes"
      : "no";
  const bestSide = sides[best] as SideEval;
  if (stale) return result("stale", reasons, { fair, sides, best });
  if (!(bestSide.netEdgePerContract >= minNetEdge)) {
    reasons.unshift(
      `best net edge ${bestSide.netEdgePerContract.toFixed(4)} below minimum ${minNetEdge.toFixed(4)}`,
    );
    return result("no-edge", reasons, { fair, sides, best });
  }

  // 7. stake
  const bankroll = p.bankrollUsd ?? p.stakeUsd;
  const sized = sizePosition({
    pFair: best === "yes" ? fair.yes : fair.no,
    price: bestSide.price,
    feePerContract: bestSide.fees.total,
    bankroll,
    fraction: p.kellyFraction ?? DEFAULT_KELLY_FRACTION,
    maxStake: p.stakeUsd,
    maxBankrollShare: 1,
  });
  // Constitution III: a stake is only suggested when every fee is known. With an unverified fee the
  // edge is still shown (so the user can see it) but nothing is sized, and spec 012 refuses a ticket.
  const feesVerified = bestSide.fees.unverified.length === 0;
  if (!feesVerified)
    reasons.push("stake withheld: fees unverified (pass protocolFeePerContract once confirmed)");
  let suggestedStakeUsd = feesVerified
    ? Math.max(0, Math.min(sized.stake, p.stakeUsd, bestSide.fill.filledUsd))
    : 0;
  if (suggestedStakeUsd > 0 && !m.fractionalTrading) {
    // Whole contracts only: round down using the fee-inclusive cost per contract.
    const costPerContract = bestSide.price + bestSide.fees.total;
    const contracts = Math.floor((suggestedStakeUsd + 1e-9) / costPerContract);
    suggestedStakeUsd = contracts * bestSide.price;
    if (contracts === 0) reasons.push("Kelly stake is below one whole contract: nothing suggested");
  }
  if (bestSide.fill.unfilledUsd > 0) {
    reasons.push(`book fills $${bestSide.fill.filledUsd} of $${p.stakeUsd}; the rest is unfillable`);
  }
  return result(best === "yes" ? "edge-yes" : "edge-no", reasons, { fair, sides, best, suggestedStakeUsd });
}

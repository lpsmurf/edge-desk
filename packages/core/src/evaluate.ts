// Evaluate one World market read through World's MCP against a Phoenix reference (spec 011 T004).
// Pure: no I/O, no clock (the caller passes nowMs). Structural input so core never imports venue-world.

import { BARRIER_MODEL_CONTINUOUS, barrierTouch, type CandleBridge } from "./barrier.js";
import { asksFor, type FillResult, walkBook, walkBookWhole } from "./depth.js";
import { feeBreakdown } from "./fees.js";
import { FRESHNESS_LIMITS_MS } from "./freshness.js";
import { sizePosition } from "./kelly.js";
import type { SportsFair } from "./sports/evaluate.js";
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
  /** true when World's open price matched its "Price to beat" subtitle (venue-world snapshot). */
  openPriceVerified?: boolean;
  closeTimeSec: number;
  twapSeconds?: number;
  /** Unix seconds; a market is not actionable before it opens (its open price may be a placeholder). */
  openTimeSec?: number;
  fractionalTrading: boolean;
  book: TopOfBookWithTs;
  readAtMs: number;
  source: string;
  /** Barrier markets: the threshold in USD. */
  barrierUsd?: number;
  /** Barrier markets: the touch window from the rule (Unix seconds, UTC calendar year). */
  barrierWindowStartSec?: number;
  barrierWindowEndSec?: number;
}

export interface PhoenixReference {
  spotUsd: number;
  sigmaAnnual: number;
  readAtMs: number;
  source: string;
  /** Phoenix 1m close of the minute ending at the market's open time, when within the candle lookback. */
  openRefUsd?: number;
  /** Which candles sigmaAnnual came from (barrier markets need the long window, spec 013 FR-002). */
  volWindow?: string;
  /** Barrier markets: Phoenix 1m extremes from the YTD observation time to now (see bridgeExtremes). */
  bridge?: CandleBridge;
}

/** Year-to-date extreme for barrier markets: an explicit input, never inferred from candles (spec 013 FR-004). */
export interface YtdExtreme {
  /** "low" for barrier-low markets, "high" for barrier-high. */
  kind: "low" | "high";
  valueUsd: number;
  /** Where the value came from (World metadata, a public price API, user-confirmed). */
  source: string;
  /** When the extreme was read; it covers the window up to this time. */
  observedAtMs: number;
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
  /** Barrier markets only: the year-to-date low (barrier-low) or high (barrier-high). */
  ytdExtreme?: YtdExtreme;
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

export interface UpDownFair {
  yes: number;
  no: number;
  method: "updown-lognormal-twap";
  /** S is the raw Phoenix spot; the model used basis.spotAdjustedUsd when a basis is present. */
  inputs: { S: number; K: number; tauSec: number; sigmaAnnual: number; twapSec: number };
  /** Per-market Phoenix − Chainlink basis (spec 015); null when there is no open-minute Phoenix reference. */
  basis: { usd: number; method: typeof OPEN_BASIS_METHOD; spotAdjustedUsd: number } | null;
}

export interface BarrierFair {
  yes: number;
  no: number;
  method: "barrier-touch";
  /** e.g. "touch, zero drift, continuous monitoring" */
  model: string;
  alreadyTouched: boolean;
  /** fair YES < 0.005: shown as ≈0, no edge claimed */
  nearZero: boolean;
  inputs: {
    S: number;
    B: number;
    direction: "low" | "high";
    /** seconds to the end of the touch window */
    tauSec: number;
    windowEnd: string;
    sigmaAnnual: number;
    volWindow: string;
    ytdExtremeUsd: number;
    ytdSource: string;
    ytdObservedAt: string;
    /** Phoenix 1m low (barrier-low) or high since the YTD reading; null when no bridge candles. */
    bridgedExtremeUsd: number | null;
    /** Extreme passed to the model: the more extreme of the YTD value and the bridge. */
    effectiveExtremeUsd: number;
    /** Candles behind the bridge: source, count and the gap window (ms); null when none were read. */
    bridge: { source: string; bars: number; fromMs: number; toMs: number } | null;
  };
}

export interface Evaluation {
  ticker: string;
  verdict: EvaluationVerdict;
  reasons: string[];
  fair: UpDownFair | BarrierFair | SportsFair | null;
  sides: { yes: SideEval | null; no: SideEval | null };
  best: "yes" | "no" | null;
  suggestedStakeUsd: number;
  inputs: EvaluationInput[];
  assumptions: string[];
  /** Why no stake is suggested even though the numbers are shown (barrier bridge checks). */
  stakeWithheld?: string[];
}

const DEFAULT_MIN_NET_EDGE = 0.02;
const DEFAULT_KELLY_FRACTION = 0.25;
/** World freshness limits (spec 011 FR-007). */
export const WORLD_LIMIT_NEAR_MS = 30_000;
export const WORLD_LIMIT_FAR_MS = 300_000;
export const NEAR_CLOSE_SEC = 3600;

export function bookTsMs(book: TopOfBookWithTs): number | null {
  const ts = [book.yes?.tsSec, book.no?.tsSec].filter((t): t is number => typeof t === "number");
  // Oldest side: a fresh quote on one side must never make a stale quote on the other look fresh.
  return ts.length > 0 ? Math.min(...ts) * 1000 : null;
}

/**
 * Re-check, at a later time, that World data already evaluated is still usable (spec 012 prepare):
 * market active and not past close, outside the settlement TWAP window (Up/Down only), and World data (older of
 * read_at and either side's book ts) within the same limit as evaluateWorldMarket's freshness step.
 * Returns the refusal reason, or null when still fresh.
 */
export function worldDataStaleReason(
  m: Pick<WorldEvalMarket, "kind" | "status" | "closeTimeSec" | "twapSeconds" | "book" | "readAtMs">,
  nowMs: number,
): string | null {
  const closeMs = m.closeTimeSec * 1000;
  if (m.kind !== "updown" && m.kind !== "barrier-low" && m.kind !== "barrier-high") {
    return `unsupported market type: ${m.kind}`;
  }
  if (m.status !== "active") return `market status is "${m.status}", not active`;
  if (!(nowMs < closeMs)) return "market is past its close time";
  const tauSec = (closeMs - nowMs) / 1000;
  // Continuous-touch barrier markets have no settlement TWAP; Up/Down markets must have one.
  if (m.kind === "updown") {
    const twapSec = m.twapSeconds ?? Number.NaN;
    if (!(Number.isInteger(twapSec) && twapSec > 0)) return "missing input: settlement TWAP window";
    if (tauSec <= twapSec) return `inside settlement window: ${tauSec} s left, TWAP ${twapSec} s`;
  }
  const bookTs = bookTsMs(m.book);
  const worldTsMs = bookTs === null ? m.readAtMs : Math.min(m.readAtMs, bookTs);
  const worldLimit = tauSec <= NEAR_CLOSE_SEC ? WORLD_LIMIT_NEAR_MS : WORLD_LIMIT_FAR_MS;
  const worldAge = nowMs - worldTsMs;
  if (!(worldAge <= worldLimit)) return `World data is ${worldAge} ms old, limit ${worldLimit} ms`;
  return null;
}

export function evalSide(
  side: "yes" | "no",
  m: Pick<WorldEvalMarket, "book" | "fractionalTrading">,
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

export const OPEN_BASIS_METHOD = "open-minute Phoenix − World open";

/**
 * Phoenix minus Chainlink at a market's open (spec 015): the Phoenix 1m close of the minute ending at
 * open, minus World's open price. Known at open; the same definition as the calibration ledger's.
 */
export const upDownOpenBasisUsd = (phoenixCloseAtOpen: number, worldOpenUsd: number): number =>
  phoenixCloseAtOpen - worldOpenUsd;

/** Max age of a YTD extreme: older readings leave too long an unobserved gap before now. */
export const YTD_EXTREME_MAX_AGE_MS = 24 * 3600_000;
const YTD_FUTURE_SKEW_MS = 60_000;
/**
 * Phoenix is not Chainlink: a Phoenix extreme within this fraction of the barrier may be a touch on the
 * settlement feed, so no stake is suggested (spec 013, Codex review).
 */
export const BARRIER_BASIS_MARGIN = 0.01;

/** Why a barrier market can't be priced with these inputs (YTD extreme, touch window, long vol), or null. */
function barrierInputRefusal(m: WorldEvalMarket, ref: PhoenixReference, p: EvaluateParams): string | null {
  const want = m.kind === "barrier-low" ? "low" : "high";
  const ytd = p.ytdExtreme;
  if (ytd === undefined) {
    return `needs YTD extreme: pass the year-to-date ${want} with its source and time (never inferred from candles)`;
  }
  if (ytd.kind !== want)
    return `needs YTD extreme: this market needs the year-to-date ${want}, got ${ytd.kind}`;
  if (!(Number.isFinite(ytd.valueUsd) && ytd.valueUsd > 0)) return "YTD extreme must be a positive USD price";
  if (ytd.source.trim() === "") return "YTD extreme needs a source";
  const startMs = (m.barrierWindowStartSec as number) * 1000;
  if (p.nowMs < startMs) return "touch window has not started yet";
  if (!Number.isFinite(ytd.observedAtMs)) return "YTD extreme needs a valid observation time";
  if (ytd.observedAtMs > p.nowMs + YTD_FUTURE_SKEW_MS) return "YTD extreme observation time is in the future";
  if (ytd.observedAtMs < startMs) return "YTD extreme was observed before the touch window started";
  const age = p.nowMs - ytd.observedAtMs;
  if (age > YTD_EXTREME_MAX_AGE_MS) {
    return `YTD extreme is ${Math.round(age / 3600_000)} h old, limit ${YTD_EXTREME_MAX_AGE_MS / 3600_000} h`;
  }
  if (ref.volWindow === undefined) {
    return "missing input: long-window volatility (14 d of hourly candles); the short Up/Down window is not used";
  }
  return null;
}

/**
 * Fair value, depth-walked fill, fees, net edge and a Kelly stake for one World market.
 * Verdict rules (spec 011 T004, spec 013), in order: unsupported kind → closed/expired → inside the
 * settlement TWAP window (Up/Down) or missing YTD extreme / long vol (barrier) → already touched
 * (barrier, fair YES = 1) → stale (World book or Phoenix; numbers still returned for display)
 * → no liquidity → fair YES ≈0 (barrier, no-edge) → edge-yes / edge-no / no-edge.
 * suggestedStakeUsd is 0 unless the verdict is an edge.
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

  /** Reasons the stake is withheld while the numbers are still shown (barrier bridge checks). */
  const withheld: string[] = [];
  const result = (verdict: EvaluationVerdict, reasons: string[], rest?: Partial<Evaluation>): Evaluation => ({
    ticker: m.ticker,
    verdict,
    // Every withheld-stake reason is stated, whatever the verdict.
    reasons: [...reasons, ...withheld.map((w) => `stake withheld: ${w}`)],
    fair: null,
    sides: { yes: null, no: null },
    best: null,
    suggestedStakeUsd: 0,
    inputs,
    assumptions,
    ...(withheld.length > 0 ? { stakeWithheld: [...withheld] } : {}),
    ...rest,
  });

  // 1. market types we can't price
  const barrierKind = m.kind === "barrier-low" || m.kind === "barrier-high";
  if (!barrierKind && m.kind !== "updown") {
    return result("unsupported", [`unsupported market type: ${m.unsupportedReason ?? "unknown"}`]);
  }
  if (barrierKind) {
    const ok =
      m.barrierUsd !== undefined &&
      m.barrierUsd > 0 &&
      Number.isFinite(m.barrierUsd) &&
      Number.isInteger(m.barrierWindowStartSec) &&
      Number.isInteger(m.barrierWindowEndSec) &&
      (m.barrierWindowEndSec as number) > (m.barrierWindowStartSec as number);
    if (!ok) return result("unsupported", ["unsupported market type: barrier rule not fully parsed"]);
  } else if (!(Number.isInteger(twapSec) && twapSec > 0)) {
    return result("not-actionable", ["missing input: settlement TWAP window"]);
  }

  // 2. closed or past close
  const closeMs = m.closeTimeSec * 1000;
  if (m.status !== "active") return result("not-actionable", [`market status is "${m.status}", not active`]);
  if (m.openTimeSec !== undefined && nowMs < m.openTimeSec * 1000) {
    return result("not-actionable", ["market has not opened yet: its open price is not final"]);
  }
  if (nowMs >= closeMs) return result("not-actionable", ["market is past its close time"]);

  // 3. market-specific inputs: settlement TWAP window and open price (Up/Down), YTD extreme (barrier)
  const tauSec = (closeMs - nowMs) / 1000;
  if (!barrierKind) {
    if (tauSec <= twapSec) {
      return result("not-actionable", [`inside settlement window: ${tauSec} s left, TWAP ${twapSec} s`]);
    }
    if (m.openPriceUsd === undefined) return result("not-actionable", ["missing input: open price"]);
  } else {
    const refusal = barrierInputRefusal(m, ref, p);
    if (refusal !== null) return result("not-actionable", [refusal]);
    const ytd = p.ytdExtreme as YtdExtreme;
    inputs.push({
      name: "barrier",
      value: m.barrierUsd as number,
      source: m.source,
      ageMs: nowMs - m.readAtMs,
    });
    inputs.push({
      name: `YTD ${ytd.kind}`,
      value: ytd.valueUsd,
      source: ytd.source,
      ageMs: nowMs - ytd.observedAtMs,
    });
    assumptions.push(
      `model: ${BARRIER_MODEL_CONTINUOUS} (rule says "at any point"); constant volatility, no jumps`,
      `touch window ends ${new Date((m.barrierWindowEndSec as number) * 1000).toISOString()} (rule year, UTC assumed)`,
      `Phoenix spot unadjusted: the Phoenix − Chainlink basis is unknown without an open reference; the ${BARRIER_BASIS_MARGIN * 100}% margin on Phoenix extremes covers it`,
      `YTD ${ytd.kind} covers the window up to ${new Date(ytd.observedAtMs).toISOString()}; the gap since then is bridged with Phoenix 1m candles (Phoenix is a proxy for Chainlink, ${BARRIER_BASIS_MARGIN * 100}% basis margin)`,
    );
  }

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
  let fair: UpDownFair | BarrierFair;
  if (!barrierKind) {
    const K = m.openPriceUsd as number;
    // Phoenix trades above Chainlink by a varying amount (spec 015): measure it at this market's open
    // minute and take it off spot. No open-minute reference → no basis (never one guessed from elsewhere).
    let basis: UpDownFair["basis"] = null;
    const openRef = ref.openRefUsd;
    if (openRef !== undefined && Number.isFinite(openRef) && openRef > 0) {
      const usd = upDownOpenBasisUsd(openRef, K);
      const spotAdjustedUsd = ref.spotUsd - usd;
      if (!(Number.isFinite(spotAdjustedUsd) && spotAdjustedUsd > 0)) {
        return result("not-actionable", [`basis ${usd} USD leaves no positive adjusted spot`]);
      }
      basis = { usd, method: OPEN_BASIS_METHOD, spotAdjustedUsd };
      inputs.push({
        name: "basis (Phoenix − World open)",
        value: usd,
        source: `${ref.source}; ${m.source}`,
        ageMs: nowMs - ref.readAtMs,
      });
      inputs.push({
        name: "spot adjusted",
        value: spotAdjustedUsd,
        source: ref.source,
        ageMs: nowMs - ref.readAtMs,
      });
    } else {
      assumptions.push(
        "no open-minute Phoenix reference: spot not adjusted for the Phoenix − Chainlink basis",
      );
      reasons.push("open price not cross-checked against Phoenix (open minute outside candle window)");
      // Structured, so check_world_order's re-evaluation enforces it too.
      if (m.openPriceVerified !== true) withheld.push("open price unverified");
    }
    const S = basis === null ? ref.spotUsd : basis.spotAdjustedUsd;
    const yes = fairYes({ S, K, tauSec, sigmaAnnual: ref.sigmaAnnual, twapSec }).pYes;
    fair = {
      yes,
      no: 1 - yes,
      method: "updown-lognormal-twap",
      inputs: { S: ref.spotUsd, K, tauSec, sigmaAnnual: ref.sigmaAnnual, twapSec },
      basis,
    };
  } else {
    const ytd = p.ytdExtreme as YtdExtreme;
    const B = m.barrierUsd as number;
    const direction = m.kind === "barrier-low" ? "low" : "high";
    const low = direction === "low";
    const through = (v: number) => (low ? v < B : v > B);
    const windowEndSec = m.barrierWindowEndSec as number;
    const touchTauSec = windowEndSec - nowMs / 1000;

    // Bridge the gap from the YTD reading to now with Phoenix candles: a touch-and-rebound in it would
    // otherwise be invisible.
    const bridge = ref.bridge;
    if (bridge === undefined) {
      withheld.push("no Phoenix candles bridge the gap since the YTD reading");
    } else if (!bridge.complete) {
      withheld.push(`Phoenix 1m bridge since the YTD reading is incomplete: ${bridge.reason ?? "unknown"}`);
    } else if (bridge.fromMs > ytd.observedAtMs) {
      withheld.push("Phoenix 1m bridge starts after the YTD reading");
    } else if (
      !(bridge.toMs <= nowMs && Math.floor(nowMs / bridge.barMs) === Math.floor(bridge.toMs / bridge.barMs))
    ) {
      // The forming candle covers its minute only up to when it was read; once now is in a later minute
      // that tail is unobserved.
      withheld.push("Phoenix 1m bridge does not reach the current minute");
    }
    const bridged = bridge === undefined ? null : low ? bridge.low : bridge.high;
    if (bridged !== null) {
      inputs.push({
        name: `Phoenix 1m ${direction} since YTD reading`,
        value: bridged,
        source: bridge?.source ?? ref.source,
        ageMs: nowMs - (bridge?.toMs ?? ref.readAtMs),
      });
    }
    const phoenixTouch =
      bridged !== null && through(bridged)
        ? `Phoenix 1m ${direction} ${bridged} since ${new Date(ytd.observedAtMs).toISOString()} is through the barrier ${B}`
        : (low ? ref.spotUsd <= B : ref.spotUsd >= B)
          ? `Phoenix spot ${ref.spotUsd} is through the barrier ${B}`
          : null;
    if (!through(ytd.valueUsd) && phoenixTouch !== null) {
      // Phoenix is not the settlement feed: no 0/1 fair value is asserted from it.
      withheld.push("probably touched on Phoenix");
      return result("not-actionable", [
        "probably touched on Phoenix; check settlement",
        phoenixTouch,
        ...reasons,
      ]);
    }
    if (
      bridged !== null &&
      (low ? bridged < B * (1 + BARRIER_BASIS_MARGIN) : bridged > B * (1 - BARRIER_BASIS_MARGIN))
    ) {
      withheld.push(
        `Phoenix 1m ${direction} ${bridged} is within ${BARRIER_BASIS_MARGIN * 100}% of the barrier ${B}; Chainlink may have touched`,
      );
    }
    const effectiveExtreme =
      bridged === null
        ? ytd.valueUsd
        : low
          ? Math.min(ytd.valueUsd, bridged)
          : Math.max(ytd.valueUsd, bridged);

    const r = barrierTouch({
      direction,
      S: ref.spotUsd,
      B,
      tauSec: touchTauSec,
      sigmaAnnual: ref.sigmaAnnual,
      extremeSoFar: effectiveExtreme,
    });
    if (!r.ok) return result("not-actionable", [`cannot price barrier: ${r.error}`]);
    fair = {
      yes: r.pYes,
      no: 1 - r.pYes,
      method: "barrier-touch",
      model: r.model,
      alreadyTouched: r.alreadyTouched,
      nearZero: r.nearZero,
      inputs: {
        S: ref.spotUsd,
        B,
        direction,
        tauSec: touchTauSec,
        windowEnd: new Date(windowEndSec * 1000).toISOString(),
        sigmaAnnual: ref.sigmaAnnual,
        volWindow: ref.volWindow as string,
        ytdExtremeUsd: ytd.valueUsd,
        ytdSource: ytd.source,
        ytdObservedAt: new Date(ytd.observedAtMs).toISOString(),
        bridgedExtremeUsd: bridged,
        effectiveExtremeUsd: effectiveExtreme,
        bridge:
          bridge === undefined
            ? null
            : { source: bridge.source, bars: bridge.bars, fromMs: bridge.fromMs, toMs: bridge.toMs },
      },
    };
    if (r.alreadyTouched) {
      // Only the explicit YTD value gets here: touches seen only on Phoenix returned above.
      return result(
        "not-actionable",
        [
          "already touched; check settlement",
          `YTD ${ytd.kind} ${ytd.valueUsd} (${ytd.source}) is through the barrier ${B}`,
          ...reasons,
        ],
        { fair },
      );
    }
  }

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
  if (fair.method === "barrier-touch" && fair.nearZero) {
    reasons.unshift(`fair YES ≈0 (${fair.yes.toExponential(2)} < 0.005): no edge claimed, fees dominate`);
    return result("no-edge", reasons, { fair, sides, best });
  }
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
  if (withheld.length > 0) {
    return result(best === "yes" ? "edge-yes" : "edge-no", reasons, {
      fair,
      sides,
      best,
      suggestedStakeUsd: 0,
    });
  }
  return result(best === "yes" ? "edge-yes" : "edge-no", reasons, { fair, sides, best, suggestedStakeUsd });
}

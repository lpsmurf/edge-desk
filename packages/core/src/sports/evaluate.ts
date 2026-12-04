// Evaluate one World sports game market against the same game's Polymarket moneyline (spec 016 T004).
// Pure: no I/O, no clock (the caller passes nowMs). Polymarket mids per outcome, proportional de-vig
// (core/devig.ts), then the same depth walk, fee rule and Kelly sizing as evaluateWorldMarket.

import { devigProportional } from "../devig.js";
import {
  bookTsMs,
  type EvaluateParams,
  type Evaluation,
  type EvaluationInput,
  type EvaluationVerdict,
  evalSide,
  NEAR_CLOSE_SEC,
  type SideEval,
  type TopOfBookWithTs,
  WORLD_LIMIT_FAR_MS,
  WORLD_LIMIT_NEAR_MS,
} from "../evaluate.js";
import { FRESHNESS_LIMITS_MS } from "../freshness.js";
import { sizePosition } from "../kelly.js";
import { worldSeriesOf } from "./leagues.js";
import { sportsSettlementCheck, tieSplitFairYes, type WorldSportsRules } from "./settlement.js";

export const SPORTS_DEVIG_METHOD =
  "proportional de-vig of Polymarket outcome mids (core/devig.ts devigProportional)";
export const EVIDENCE_NOT_PROOF =
  "Polymarket is another prediction market, not a sharp bookmaker: agreement is evidence, not proof.";
/** Polymarket quotes older than this are stale (spec 016: 60 s, the bookmaker limit). */
export const POLYMARKET_LIMIT_MS = FRESHNESS_LIMITS_MS.bookmaker;
/** A wider Polymarket spread makes the mid meaningless: no reference price. */
export const MAX_REFERENCE_SPREAD = 0.1;
/** Outcome mids of one game must add up to roughly 1, or they are not one coherent set of prices. */
export const MIDS_SUM_RANGE: readonly [number, number] = [0.9, 1.1];

/** Live top of book for one Polymarket outcome token (CLOB /book), linked to its World market. */
export interface PolymarketQuote {
  worldTicker: string;
  label: string;
  draw: boolean;
  bid: number | null;
  ask: number | null;
  /** CLOB book timestamp, Unix ms; null when absent */
  bookTsMs: number | null;
  fetchedAtMs: number;
  source: string;
}

export interface SportsReference {
  slug: string;
  gameStartMs: number;
  matchConfidence: number;
  matchReason: string;
  /** One quote per World outcome market of the game (2, or 3 with a draw). */
  quotes: PolymarketQuote[];
  /** Polymarket's home/away per linked World market ticker (event teams' ordering); absent when unknown */
  homeAway?: Record<string, "home" | "away" | null>;
}

/** Structural subset of venue-world's WorldMarketSnapshot for a game market. */
export interface WorldSportsEvalMarket {
  ticker: string;
  status: string;
  closeTimeSec: number;
  fractionalTrading: boolean;
  book: TopOfBookWithTs;
  readAtMs: number;
  source: string;
  /** World market title (the outcome, e.g. "CHI Bulls" or "Draw") */
  title: string;
  /** Settlement rule parts from world_get_markets; undefined when the agent passed none */
  rules?: WorldSportsRules;
}

export interface SportsOutcomeFair {
  label: string;
  worldTicker: string;
  draw: boolean;
  bid: number;
  ask: number;
  mid: number;
  spread: number;
  fair: number;
  readAt: string;
  source: string;
}

export interface SportsFair {
  yes: number;
  no: number;
  method: "devig-proportional";
  devig: typeof SPORTS_DEVIG_METHOD;
  reference: {
    venue: "Polymarket";
    slug: string;
    gameStart: string;
    matchConfidence: number;
    matchReason: string;
    /** sum of outcome mids before de-vig */
    overround: number;
    outcomes: SportsOutcomeFair[];
  };
  note: typeof EVIDENCE_NOT_PROOF;
}

const DEFAULT_MIN_NET_EDGE = 0.02;
const DEFAULT_KELLY_FRACTION = 0.25;

/**
 * Fair value from Polymarket, depth-walked World fill, fees, net edge and a Kelly stake for one World game
 * market. Verdict rules, in order: closed/expired → no reference price (no confident match, missing or
 * unusable Polymarket book, candidate or home/away disagreement) → in-play → stale (World or Polymarket; numbers still returned) → no
 * liquidity → edge-yes / edge-no / no-edge. A stake is suggested only with an edge and every fee verified.
 */
export function evaluateWorldSportsMarket(
  m: WorldSportsEvalMarket,
  ref: SportsReference | { noReference: string },
  p: EvaluateParams,
): Evaluation {
  const { nowMs } = p;
  const minNetEdge = p.minNetEdge ?? DEFAULT_MIN_NET_EDGE;
  const platformFeeScale = p.platformFeeScale ?? 0;
  const assumptions: string[] = [
    "World book is top of book only; anything beyond the top ask is unfillable",
    m.fractionalTrading
      ? "fractional contracts allowed"
      : "whole contracts only (fractional trading disabled)",
    `platform fee scale ${platformFeeScale}${p.platformFeeScale === undefined ? " (default: PayBox orders carry no Edge Desk fee)" : ""}`,
    EVIDENCE_NOT_PROOF,
  ];
  if (p.protocolFeePerContract === undefined)
    assumptions.push("World protocol fee unverified: assumed 0 per contract");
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

  /** Reasons the stake is withheld while the numbers are still shown (settlement checks). */
  const withheld: string[] = [];
  const result = (verdict: EvaluationVerdict, reasons: string[], rest?: Partial<Evaluation>): Evaluation => ({
    ticker: m.ticker,
    verdict,
    reasons: [...reasons, ...withheld.map((w) => `stake withheld: ${w}`)],
    ...(withheld.length > 0 ? { stakeWithheld: [...withheld] } : {}),
    fair: null,
    sides: { yes: null, no: null },
    best: null,
    suggestedStakeUsd: 0,
    inputs,
    assumptions,
    ...rest,
  });

  // 1. closed or past close
  const closeMs = m.closeTimeSec * 1000;
  if (m.status !== "active") return result("not-actionable", [`market status is "${m.status}", not active`]);
  if (nowMs >= closeMs) return result("not-actionable", ["market is past its close time"]);

  // 2. reference
  if ("noReference" in ref) return result("not-actionable", [`no reference price: ${ref.noReference}`]);
  const own = ref.quotes.find((q) => q.worldTicker === m.ticker);
  if (own === undefined) {
    return result("not-actionable", [
      "no reference price: this World market is not linked to a Polymarket outcome",
    ]);
  }
  inputs.push({
    name: "Polymarket game start ts",
    value: ref.gameStartMs,
    source: `Polymarket Gamma ${ref.slug}`,
    ageMs: nowMs - Math.min(...ref.quotes.map((q) => q.fetchedAtMs)),
  });

  // 3. in-play
  if (nowMs >= ref.gameStartMs) {
    return result("not-actionable", [
      `in-play not supported: game started ${new Date(ref.gameStartMs).toISOString()} (Polymarket ${ref.slug})`,
    ]);
  }

  // 4. settlement: verified World rule, candidate, home/away, same basis as Polymarket's assumed one
  const check = sportsSettlementCheck({
    series: worldSeriesOf(m.ticker),
    marketTitle: m.title,
    draw: own.draw,
    rules: m.rules,
    pmHomeAway: ref.homeAway?.[m.ticker],
  });
  assumptions.push(...check.notes);
  if (check.refuse !== null) return result("not-actionable", [`no reference price: ${check.refuse}`]);
  withheld.push(...check.withheld);

  // 5. Polymarket books usable as a reference
  const outcomes: SportsOutcomeFair[] = [];
  let oldestPmMs = Number.POSITIVE_INFINITY;
  for (const q of ref.quotes) {
    const tsMs = q.bookTsMs === null ? q.fetchedAtMs : Math.min(q.fetchedAtMs, q.bookTsMs);
    oldestPmMs = Math.min(oldestPmMs, tsMs);
    const src = `${q.source} (${q.label})`;
    if (q.bid !== null)
      inputs.push({ name: `Polymarket ${q.label} bid`, value: q.bid, source: src, ageMs: nowMs - tsMs });
    if (q.ask !== null)
      inputs.push({ name: `Polymarket ${q.label} ask`, value: q.ask, source: src, ageMs: nowMs - tsMs });
    const { bid, ask } = q;
    if (bid === null || ask === null || !(bid > 0 && ask < 1 && bid <= ask)) {
      return result("not-actionable", [
        `no reference price: Polymarket book for ${q.label} is one-sided or invalid`,
      ]);
    }
    const spread = ask - bid;
    if (spread > MAX_REFERENCE_SPREAD + 1e-12) {
      return result("not-actionable", [
        `no reference price: Polymarket spread ${spread.toFixed(3)} for ${q.label} is above ${MAX_REFERENCE_SPREAD}`,
      ]);
    }
    outcomes.push({
      label: q.label,
      worldTicker: q.worldTicker,
      draw: q.draw,
      bid,
      ask,
      mid: (bid + ask) / 2,
      spread,
      fair: Number.NaN,
      readAt: new Date(tsMs).toISOString(),
      source: q.source,
    });
  }
  const overround = outcomes.reduce((a, o) => a + o.mid, 0);
  if (!(overround >= MIDS_SUM_RANGE[0] && overround <= MIDS_SUM_RANGE[1])) {
    return result("not-actionable", [
      `no reference price: Polymarket outcome mids sum to ${overround.toFixed(3)}, outside ${MIDS_SUM_RANGE.join("–")}`,
    ]);
  }
  // Decimal odds 1/mid through the existing proportional de-vig: fair_i = mid_i / Σ mid.
  const fairs = devigProportional(outcomes.map((o) => 1 / o.mid));
  outcomes.forEach((o, i) => {
    o.fair = fairs[i] as number;
  });
  let ownFair = outcomes.find((o) => o.worldTicker === m.ticker)?.fair as number;
  if (check.worldBasis === "full game; tie pays 50/50") {
    // World NFL pays 0.5 on a tie. Polymarket quotes no tie price: under the same 50/50 rule its two-way
    // de-vigged price already is P(win) + 0.5·P(tie), so P(tie) enters as 0 here.
    ownFair = tieSplitFairYes(ownFair, 0);
    assumptions.push(
      "World pays 0.5 on a tie: fair YES = P(win) + 0.5·P(tie); Polymarket's two-way price is taken as that quantity",
    );
  }
  const fair: SportsFair = {
    yes: ownFair,
    no: 1 - ownFair,
    method: "devig-proportional",
    devig: SPORTS_DEVIG_METHOD,
    reference: {
      venue: "Polymarket",
      slug: ref.slug,
      gameStart: new Date(ref.gameStartMs).toISOString(),
      matchConfidence: ref.matchConfidence,
      matchReason: ref.matchReason,
      overround,
      outcomes,
    },
    note: EVIDENCE_NOT_PROOF,
  };

  // 6. freshness
  const reasons: string[] = [];
  const tauSec = (closeMs - nowMs) / 1000;
  const worldLimit = tauSec <= NEAR_CLOSE_SEC ? WORLD_LIMIT_NEAR_MS : WORLD_LIMIT_FAR_MS;
  const worldAge = nowMs - worldTsMs;
  if (worldAge > worldLimit) {
    reasons.push(
      `stale World data: ${worldAge} ms old, limit ${worldLimit} ms (older of book ts and read_at)`,
    );
  }
  const pmAge = nowMs - oldestPmMs;
  if (pmAge > POLYMARKET_LIMIT_MS) {
    reasons.push(`stale reference: Polymarket ${pmAge} ms old, limit ${POLYMARKET_LIMIT_MS} ms`);
  }
  const stale = reasons.length > 0;

  // 7. sides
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

  // 8. stake: same rule as evaluateWorldMarket (constitution III: no stake while any fee is unverified)
  const sized = sizePosition({
    pFair: best === "yes" ? fair.yes : fair.no,
    price: bestSide.price,
    feePerContract: bestSide.fees.total,
    bankroll: p.bankrollUsd ?? p.stakeUsd,
    fraction: p.kellyFraction ?? DEFAULT_KELLY_FRACTION,
    maxStake: p.stakeUsd,
    maxBankrollShare: 1,
  });
  const feesVerified = bestSide.fees.unverified.length === 0;
  if (!feesVerified)
    reasons.push("stake withheld: fees unverified (pass protocolFeePerContract once confirmed)");
  let suggestedStakeUsd = feesVerified
    ? Math.max(0, Math.min(sized.stake, p.stakeUsd, bestSide.fill.filledUsd))
    : 0;
  if (suggestedStakeUsd > 0 && !m.fractionalTrading) {
    const costPerContract = bestSide.price + bestSide.fees.total;
    const contracts = Math.floor((suggestedStakeUsd + 1e-9) / costPerContract);
    suggestedStakeUsd = contracts * bestSide.price;
    if (contracts === 0) reasons.push("Kelly stake is below one whole contract: nothing suggested");
  }
  if (bestSide.fill.unfilledUsd > 0) {
    reasons.push(`book fills $${bestSide.fill.filledUsd} of $${p.stakeUsd}; the rest is unfillable`);
  }
  return result(best === "yes" ? "edge-yes" : "edge-no", reasons, {
    fair,
    sides,
    best,
    suggestedStakeUsd: withheld.length > 0 ? 0 : suggestedStakeUsd,
  });
}

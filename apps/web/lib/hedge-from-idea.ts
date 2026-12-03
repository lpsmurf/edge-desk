import { binaryDelta, type HedgeResult, hedgeForPosition, type Idea, type Input } from "@edge-desk/core";
import { DEFAULT_TICKET_LIMITS, type TicketRequest } from "@edge-desk/ticket";

/**
 * Phoenix hedge for a World Up/Down idea (spec 004, T004): delta from the same model inputs the
 * idea was priced with, sized by hedgeForPosition for the idea's suggested stake.
 */

/** Phoenix lot sizes in base units (baseLotsDecimals 4/3/2, read from the exchange on 3 Dec 2026). */
export const PHOENIX_LOT_SIZE: Readonly<Record<string, number>> = { BTC: 0.0001, ETH: 0.001, SOL: 0.01 };

export type HedgePlan =
  | {
      ok: true;
      request: TicketRequest;
      hedge: HedgeResult;
      /** Inputs the hedge was sized from, with their source and time. */
      inputs: Input[];
      contracts: number;
    }
  | { ok: false; reason: string; hedge?: HedgeResult };

const find = (idea: Idea, re: RegExp) => idea.inputs.find((i) => re.test(i.label));

export function hedgePlanForIdea(idea: Idea, nowMs: number): HedgePlan {
  if (idea.dataMode === "fixture") {
    return { ok: false, reason: "Fixture World data: an idea built from it can never be traded or hedged." };
  }
  const mark = find(idea, /^Phoenix .* mark/);
  const open = find(idea, /^World open price/);
  const vol = find(idea, /^Realized vol/);
  const tau = find(idea, /^Seconds to close/);
  if (!mark || !open || !vol || !tau) {
    return {
      ok: false,
      reason: "No hedge: the model inputs (Phoenix price, open price, volatility) are missing.",
    };
  }
  const symbol = mark.label.split(" ")[1] ?? "";
  const lotSize = PHOENIX_LOT_SIZE[symbol];
  if (!lotSize) return { ok: false, reason: `No Phoenix market configured for ${symbol || "this asset"}.` };
  if (idea.price === null || !(idea.price > 0)) return { ok: false, reason: "No ask: nothing to hedge." };

  // Seconds to close was measured when the idea was built; age it to now.
  const tauSec = tau.value - Math.max(0, (nowMs - Date.parse(tau.fetchedAt)) / 1000);
  const stakeUsd = idea.suggestedStakeCash;
  const contracts = stakeUsd / idea.price;
  const outcome = /^(no|down)$/i.test(idea.outcome) ? "NO" : "YES";
  const { delta } = binaryDelta({ S: mark.value, K: open.value, tauSec, sigmaAnnual: vol.value });
  const hedge = hedgeForPosition({
    outcome,
    contracts,
    delta,
    S: mark.value,
    lotSize,
    minSize: lotSize,
    tauSec,
    relGap: Math.abs(mark.value - open.value) / open.value,
    stakeUsd,
  });
  if (hedge.side === null || hedge.reason !== null) {
    const why =
      hedge.reason === "below-minimum"
        ? `The hedge (${(contracts * delta).toPrecision(2)} ${symbol}) is below one Phoenix lot.`
        : "The position has no price sensitivity to hedge right now.";
    return { ok: false, reason: why, hedge };
  }
  return {
    ok: true,
    request: {
      symbol,
      side: hedge.side,
      baseUnits: hedge.baseUnits,
      maxSlippageBps: DEFAULT_TICKET_LIMITS.maxSlippageBps,
    },
    hedge,
    inputs: [mark, open, vol, tau],
    contracts,
  };
}

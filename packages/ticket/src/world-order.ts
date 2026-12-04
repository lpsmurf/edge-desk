// World order ticket from a spec 011 evaluation, and the exact PayBox `world_buy_outcome` arguments
// (spec 012 T002). Edge Desk never submits: the user's own agent session adds its credential_id and
// submits once under an approval-gated grant; the user approves in PayBox.
// Separate subpath export (`@edge-desk/ticket/world-order`) because it uses node:crypto and the
// package root is bundled into browser code.

import { createHash } from "node:crypto";
import { isPublicKey } from "./base58.js";

export interface WorldOrderInput {
  evaluationId: string;
  inputHash: string;
  ticker: string;
  title: string;
  side: "yes" | "no";
  /** The outcome mint to buy; must equal yesMint or noMint for `side`. */
  mint: string;
  yesMint: string;
  noMint: string;
  /** The evaluation's suggestedStakeUsd. */
  stakeUsd: number;
  /** Evaluated average fill price per contract. */
  avgPrice: number;
  netEdgePerContract: number;
  contracts: number;
}

export interface WorldOrderLimits {
  maxUsd: number;
  slippageBps: number;
  expirySec: number;
  minNetEdge: number;
}

/** Spec 012 FR-002 defaults. */
export const DEFAULT_WORLD_ORDER_LIMITS: Readonly<WorldOrderLimits> = Object.freeze({
  maxUsd: 25,
  slippageBps: 200,
  expirySec: 120,
  minNetEdge: 0.02,
});

/** No configuration may go past these (minNetEdge: never below). */
export const WORLD_ORDER_HARD_CAPS: Readonly<WorldOrderLimits> = Object.freeze({
  maxUsd: 100,
  slippageBps: 500,
  expirySec: 300,
  minNetEdge: 0.01,
});

export interface WorldOrderTicket {
  id: string;
  evaluationId: string;
  inputHash: string;
  ticker: string;
  title: string;
  side: "yes" | "no";
  mint: string;
  /**
   * Integer string, atomic USDC (1e-6), rounded up from the stake by less than one atomic unit so
   * it covers every evaluated contract; the cap is checked on this rounded value.
   */
  sizeAtomicUsdc: string;
  /** avgPrice × (1 + slippageBps / 1e4), capped at 1. */
  maxAvgPrice: number;
  slippageBps: number;
  createdAtMs: number;
  expiresAtMs: number;
  minNetEdge: number;
}

/** PayBox `world_buy_outcome` arguments without credential_id, which only the user's session fills in. */
export interface WorldBuyOutcomeArgs {
  market_mint: string;
  size: string;
  slippage_bps: number;
}

export type WorldOrderRefusal =
  | "invalid-limits"
  | "invalid-input"
  | "no-stake"
  | "over-cap"
  | "edge-below-min"
  | "invalid-mint"
  | "mint-side-mismatch"
  | "size-too-small";

export class WorldOrderError extends Error {
  constructor(
    readonly reason: WorldOrderRefusal,
    message: string,
  ) {
    super(message);
    this.name = "WorldOrderError";
  }
}

/** One USDC cent in atomic units. */
const MIN_SIZE_ATOMIC = 10_000;

/** Limits from env, each falling back to the default when unset or outside (0, hard cap]. */
export function worldOrderLimitsFromEnv(env: Record<string, string | undefined>): {
  limits: WorldOrderLimits;
  notes: string[];
} {
  const notes: string[] = [];
  const pick = (name: string, dflt: number, ok: (n: number) => boolean): number => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return dflt;
    const n = Number(raw);
    if (Number.isFinite(n) && ok(n)) return n;
    notes.push(`${name}="${raw.slice(0, 32)}" ignored (out of range); using ${dflt}`);
    return dflt;
  };
  const d = DEFAULT_WORLD_ORDER_LIMITS;
  const c = WORLD_ORDER_HARD_CAPS;
  return {
    limits: {
      maxUsd: pick("EDGE_WORLD_MAX_USD", d.maxUsd, (n) => n > 0 && n <= c.maxUsd),
      slippageBps: pick(
        "EDGE_WORLD_SLIPPAGE_BPS",
        d.slippageBps,
        (n) => Number.isInteger(n) && n >= 1 && n <= c.slippageBps,
      ),
      expirySec: pick(
        "EDGE_WORLD_EXPIRY_SEC",
        d.expirySec,
        (n) => Number.isInteger(n) && n >= 10 && n <= c.expirySec,
      ),
      minNetEdge: pick("EDGE_WORLD_MIN_NET_EDGE", d.minNetEdge, (n) => n >= c.minNetEdge && n < 1),
    },
    notes,
  };
}

function checkLimits(l: WorldOrderLimits): void {
  const c = WORLD_ORDER_HARD_CAPS;
  const ok =
    Number.isFinite(l.maxUsd) &&
    l.maxUsd > 0 &&
    l.maxUsd <= c.maxUsd &&
    Number.isInteger(l.slippageBps) &&
    l.slippageBps >= 1 &&
    l.slippageBps <= c.slippageBps &&
    Number.isInteger(l.expirySec) &&
    l.expirySec >= 1 &&
    l.expirySec <= c.expirySec &&
    Number.isFinite(l.minNetEdge) &&
    l.minNetEdge >= c.minNetEdge &&
    l.minNetEdge < 1;
  if (!ok) throw new WorldOrderError("invalid-limits", "ticket limits are outside the hard caps");
}

/** JSON with sorted object keys, so equal ticket bodies hash equally. */
function canonicalJson(v: unknown): string {
  if (v !== null && typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/**
 * Builds the ticket or throws WorldOrderError with the refusal reason. The mint is taken from the
 * evaluation's market and checked against the side; it is never looked up again.
 */
export function buildWorldOrderTicket(
  input: WorldOrderInput,
  limits: WorldOrderLimits = DEFAULT_WORLD_ORDER_LIMITS,
  nowMs: number = Date.now(),
): WorldOrderTicket {
  checkLimits(limits);
  const refuse = (reason: WorldOrderRefusal, message: string): never => {
    throw new WorldOrderError(reason, message);
  };
  if (input.side !== "yes" && input.side !== "no") refuse("invalid-input", "side must be yes or no");
  if (!(input.avgPrice > 0 && input.avgPrice <= 1)) refuse("invalid-input", "avgPrice must be in (0, 1]");
  if (!(Number.isFinite(input.contracts) && input.contracts > 0)) {
    refuse("invalid-input", "contracts must be positive");
  }
  if (!Number.isFinite(nowMs)) refuse("invalid-input", "nowMs must be finite");
  if (!(Number.isFinite(input.stakeUsd) && input.stakeUsd > 0)) {
    refuse("no-stake", "no stake: the evaluation suggested $0");
  }
  if (input.stakeUsd > limits.maxUsd) {
    refuse("over-cap", `stake $${input.stakeUsd} is above the $${limits.maxUsd} per-ticket cap`);
  }
  if (!(input.netEdgePerContract >= limits.minNetEdge)) {
    refuse(
      "edge-below-min",
      `net edge ${input.netEdgePerContract} is below the minimum ${limits.minNetEdge}`,
    );
  }
  for (const m of [input.mint, input.yesMint, input.noMint]) {
    if (!isPublicKey(m)) refuse("invalid-mint", "mint is not a base58 Solana public key");
  }
  if (input.yesMint === input.noMint) refuse("mint-side-mismatch", "YES and NO mints must differ");
  if (input.mint !== (input.side === "yes" ? input.yesMint : input.noMint)) {
    refuse("mint-side-mismatch", `mint is not the ${input.side.toUpperCase()} mint of this market`);
  }
  // The stake is the cost of whole contracts (contracts × price). Round UP to the smallest atomic USDC
  // amount that covers it, so PayBox's exact-in size buys every evaluated contract (rounding down
  // lost a whole contract: 2 × 0.57681542 = 1.15363084 → 1153630 atomic buys only 1). The extra is
  // under one atomic unit ($0.000001); the epsilon absorbs float noise such as 1153630.8400000001.
  const atomic = Math.ceil(input.stakeUsd * 1e6 - 1e-6);
  if (atomic > Math.floor(limits.maxUsd * 1e6)) refuse("over-cap", "size rounds above the ticket cap");
  if (atomic < MIN_SIZE_ATOMIC) refuse("size-too-small", "size is below one USDC cent");

  const body = {
    evaluationId: input.evaluationId,
    inputHash: input.inputHash,
    ticker: input.ticker,
    title: input.title,
    side: input.side,
    mint: input.mint,
    sizeAtomicUsdc: String(atomic),
    maxAvgPrice: Math.min(1, input.avgPrice * (1 + limits.slippageBps / 1e4)),
    slippageBps: limits.slippageBps,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + limits.expirySec * 1000,
    minNetEdge: limits.minNetEdge,
  };
  const id = `wt_${createHash("sha256").update(canonicalJson(body)).digest("hex").slice(0, 16)}`;
  return { id, ...body };
}

/**
 * Exactly { market_mint, size, slippage_bps } from the ticket. No credential_id, ever.
 * value_cents is deliberately NOT passed: its semantics in PayBox's schema are unverified, so it
 * cannot be used as a price cap. PayBox's slippage_bps is relative to PayBox's own quote at approval
 * time, so maxAvgPrice / expiry / minNetEdge are enforced only by check_world_order before submit.
 */
export function worldBuyOutcomeArgs(ticket: WorldOrderTicket): WorldBuyOutcomeArgs {
  return { market_mint: ticket.mint, size: ticket.sizeAtomicUsdc, slippage_bps: ticket.slippageBps };
}

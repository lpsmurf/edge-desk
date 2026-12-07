import {
  checkPhoenixQuote,
  checkPhoenixSize,
  DEFAULT_TICKET_LIMITS,
  expectedOrderFromSummary,
  HARD_MAX_NOTIONAL_USD,
  isPublicKey,
  type OrderTxExpectation,
  type TicketLimits,
  TxCheckError,
} from "@edge-desk/ticket";
import {
  type BuildMarketOrderInput,
  type MarginPreview,
  type MarketOrderSummary,
  PhoenixOrderError,
  type PhoenixOrderErrorCode,
  PhoenixTimeoutError,
  type UnsignedOrderTx,
} from "@edge-desk/venue-phoenix";
import { z } from "zod";
import { RpcError, type SimulationResult } from "./solana-rpc";

/**
 * POST /api/ticket/phoenix (spec 004, FR-001/FR-003/FR-004). Builds an unsigned Phoenix market
 * order for the connected wallet, checks it against the ticket limits, previews margin and
 * simulates it. It never receives a signature or a secret and never sends anything on-chain.
 * Dependencies are injected so the handler is tested without network.
 */

export type TicketRouteErrorCode =
  | "invalid-json"
  | "aborted-body"
  | "invalid-input"
  | "invalid-authority"
  | "over-limit"
  | "price-check"
  | "simulation-failed"
  | "unsafe-transaction"
  | "upstream-timeout"
  | Exclude<PhoenixOrderErrorCode, "invalid-input">;

export interface TicketRouteError {
  code: TicketRouteErrorCode;
  message: string;
  /** Field paths that failed validation; never their values. */
  fields?: string[];
  /** Trimmed simulation logs, for "simulation-failed". */
  logs?: string[];
  /** On-chain error, for "simulation-failed". */
  err?: string | null;
  /** Activation steps, for "account-not-activated". */
  onboarding?: string;
}

export interface TicketRouteOk {
  txBase64: string;
  summary: MarketOrderSummary;
  margin: MarginPreview;
  simulation: SimulationResult;
  limits: TicketLimits;
}

export interface TicketRouteDeps {
  /** Order plus margin preview from one set of Phoenix reads (buildOrderTicket). */
  build: (
    input: BuildMarketOrderInput,
    options: { timeoutMs: number },
  ) => Promise<{ order: UnsignedOrderTx; margin: MarginPreview }>;
  simulate: (txBase64: string) => Promise<SimulationResult>;
  /**
   * Throws TxCheckError unless the bytes are exactly the accepted order shape (verifyOrderTx):
   * fee payer, the decoded order (market, side, lots, tick price limit) and blockhash from
   * `expected`. `expected.traderAccount` is the summary's claim; the server re-derives the trader
   * PDA and compares it with both the claim and the bytes.
   */
  verify: (txBase64: string, expected: OrderTxExpectation) => unknown;
  limits: TicketLimits;
  timeoutMs: number;
}

export const MAX_BODY_BYTES = 4096;

const decimal = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,12})?$/;

export const TicketBody = z
  .object({
    authority: z.string().max(64),
    symbol: z.string().regex(/^[A-Z0-9]{1,16}$/),
    side: z.enum(["long", "short"]),
    baseUnits: z.union([
      z.number().finite().positive().max(1e12),
      z
        .string()
        .regex(decimal)
        .refine((s) => Number(s) > 0),
    ]),
    maxSlippageBps: z.number().int().min(1).max(5000),
  })
  .strict();

const PHOENIX_STATUS: Record<PhoenixOrderErrorCode, number> = {
  "account-not-activated": 409,
  "unknown-symbol": 400,
  "market-inactive": 409,
  "invalid-input": 400,
  "builder-unavailable": 502,
  "stale-market-data": 503,
  "ticket-expired": 409,
  "order-build-failed": 502,
  "api-error": 502,
  "rpc-error": 502,
};

type Reply = { status: number; body: TicketRouteOk | TicketRouteError };

const fail = (status: number, code: TicketRouteErrorCode, message: string, extra = {}): Reply => ({
  status,
  body: { code, message, ...extra },
});

/** Exact decimal text for the SDK (it parses strings without float noise). */
const toDecimalText = (v: number | string): string =>
  typeof v === "string" ? v : v.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 12 });

function fromError(err: unknown): Reply {
  if (err instanceof PhoenixOrderError) {
    if ((err as { cause?: unknown }).cause instanceof PhoenixTimeoutError) {
      return fail(504, "upstream-timeout", "Phoenix or the Solana RPC did not answer in time.");
    }
    return fail(PHOENIX_STATUS[err.code], err.code, err.message, {
      ...(err.onboarding ? { onboarding: err.onboarding } : {}),
    });
  }
  if (err instanceof PhoenixTimeoutError) {
    return fail(504, "upstream-timeout", "Phoenix or the Solana RPC did not answer in time.");
  }
  if (err instanceof RpcError) {
    return fail(err.code === "upstream-timeout" ? 504 : 502, err.code, err.message);
  }
  return fail(502, "order-build-failed", "Could not build the Phoenix order.");
}

/** Parse `rawBody` (request text) and build, check and simulate the order. */
export async function handleTicketRequest(rawBody: string, deps: TicketRouteDeps): Promise<Reply> {
  if (new TextEncoder().encode(rawBody).length > MAX_BODY_BYTES) {
    return fail(413, "invalid-input", "Request body is too large.");
  }
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return fail(400, "invalid-json", "Request body must be JSON.");
  }
  const parsed = TicketBody.safeParse(json);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "(body)"))];
    return fail(400, "invalid-input", "Invalid order input.", { fields });
  }
  const input = parsed.data;
  // Checked separately so a bad key gets its own code; the value is never echoed.
  if (!isPublicKey(input.authority)) {
    return fail(400, "invalid-authority", "authority must be a base58 32-byte Solana public key.");
  }
  if (input.maxSlippageBps > deps.limits.maxSlippageBps) {
    return fail(422, "over-limit", `Slippage is above the ${deps.limits.maxSlippageBps} bps limit.`);
  }

  const baseUnits = toDecimalText(input.baseUnits);
  // Price-independent size cap before any Phoenix read (audit A-1).
  const tooBig = checkPhoenixSize(input.symbol, Number(baseUnits), deps.limits);
  if (tooBig) return fail(422, "over-limit", tooBig.message);
  let built: { order: UnsignedOrderTx; margin: MarginPreview };
  try {
    built = await deps.build(
      {
        authority: input.authority,
        symbol: input.symbol,
        side: input.side,
        baseUnits,
        maxSlippageBps: input.maxSlippageBps,
      },
      { timeoutMs: deps.timeoutMs },
    );
  } catch (err) {
    return fromError(err);
  }
  const { margin } = built;
  const { summary, txBase64 } = built.order;

  // Size cap, mark vs oracle, and the worst-case notional (size at the adverse price limit, or at
  // max(mark, oracle) for a short), not just at mark.
  const over = checkPhoenixQuote(summary, deps.limits);
  if (over) return fail(422, over.code === "price-check" ? "price-check" : "over-limit", over.message);

  // The summary against the request, then the bytes against the summary: v0, one empty
  // signature, paid by the caller, ComputeBudget + Phoenix only, and the order the user asked for.
  try {
    const expected = expectedOrderFromSummary(summary, {
      symbol: input.symbol,
      side: input.side,
      baseUnits: Number(baseUnits),
      maxSlippageBps: input.maxSlippageBps,
    });
    await deps.verify(txBase64, {
      feePayer: input.authority,
      traderAccount: summary.traderAccount,
      order: expected.order,
      recentBlockhash: expected.recentBlockhash,
    });
  } catch (err) {
    console.warn(`ticket/phoenix: tx check ${err instanceof TxCheckError ? err.code : "error"}`);
    return fail(500, "unsafe-transaction", "The built transaction failed its safety check.");
  }

  let simulation: SimulationResult;
  try {
    simulation = await deps.simulate(txBase64);
  } catch (err) {
    return fromError(err);
  }
  if (!simulation.ok) {
    return fail(422, "simulation-failed", "The order failed in simulation; nothing was sent.", {
      logs: simulation.logs,
      err: simulation.err,
    });
  }
  return {
    status: 200,
    body: { txBase64, summary, margin, simulation: { ...simulation, logs: [] }, limits: deps.limits },
  };
}

/** Ticket limits from server env, falling back to the defaults when unset or invalid. */
export function limitsFromEnv(env: Record<string, string | undefined>): TicketLimits {
  const num = (v: string | undefined, ok: (n: number) => boolean, dflt: number) => {
    const n = v === undefined || v === "" ? Number.NaN : Number(v);
    return Number.isFinite(n) && ok(n) ? n : dflt;
  };
  return {
    // Settings can only lower the $100 hard cap.
    maxNotionalUsd: Math.min(
      num(env.TICKET_MAX_NOTIONAL_USD, (n) => n > 0, DEFAULT_TICKET_LIMITS.maxNotionalUsd),
      HARD_MAX_NOTIONAL_USD,
    ),
    maxSlippageBps: num(
      env.TICKET_MAX_SLIPPAGE_BPS,
      (n) => Number.isInteger(n) && n >= 1 && n <= 5000,
      DEFAULT_TICKET_LIMITS.maxSlippageBps,
    ),
    ttlMs: DEFAULT_TICKET_LIMITS.ttlMs,
  };
}

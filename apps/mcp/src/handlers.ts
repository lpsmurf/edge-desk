// Tool handlers shared by the MCP server and the `edge` CLI. Read-only: nothing here signs or submits.
import { type DataMode, type Idea, type LedgerSummary, parseLedger, summarizeLedger } from "@edge-desk/core";
import {
  CALIBRATE_COMMAND,
  type Coverage,
  calibrationLedgerPath,
  displayPath,
  type Envelope,
  formatReport,
  paperLedgerPath,
  protocolFeeFromEnv,
  readLedgerText,
  runScan,
  type SourceError,
} from "@edge-desk/recorder";
import {
  checkQuoteLimits,
  DEFAULT_TICKET_LIMITS,
  expectedOrderFromSummary,
  isPublicKey,
  type TicketLimits,
  TxCheckError,
  verifyOrderTx,
} from "@edge-desk/ticket";
import {
  type BuildMarketOrderInput,
  buildOrderTicket,
  DEFAULT_SOLANA_RPC_URL,
  type MarginPreview,
  PHOENIX_PROGRAM_ID,
  PhoenixOrderError,
  PhoenixTimeoutError,
  traderAccountFor,
  type UnsignedOrderTx,
} from "@edge-desk/venue-phoenix";

/** Where ideas come from; injected so tests need no network. */
export type ScanSource = () => Promise<Envelope>;

/** Fixtures unless WORLD_API_KEY is set (live mode). */
export const defaultSource: ScanSource = () => {
  const fee = protocolFeeFromEnv();
  return runScan({
    fixtures: !process.env.WORLD_API_KEY,
    ...(fee === undefined ? {} : { protocolFeePerContract: fee }),
  });
};

export interface Meta {
  dataMode: DataMode;
  generatedAt: string;
}

export interface ListIdeasInput {
  minNetEdge?: number | undefined;
  actionableOnly?: boolean | undefined;
  limit?: number | undefined;
}

export type ListIdeasResult = Meta & {
  notes: string[];
  /** partial failures: series/assets that could not be read */
  coverage: Coverage;
  errors: SourceError[];
  count: number;
  ideas: Idea[];
};

export type ExplainIdeaResult = Meta & { idea: Idea; notes: string[] };

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** True for a canonical Solana public key: base58 that decodes to exactly 32 bytes. */
export function isSolanaAddress(s: string): boolean {
  if (s.length < 32 || s.length > 44) return false;
  let n = 0n;
  for (const ch of s) {
    const d = B58.indexOf(ch);
    if (d < 0) return false;
    n = n * 58n + BigInt(d);
  }
  const lead = s.length - s.replace(/^1+/, "").length;
  const hex = n === 0n ? "" : n.toString(16);
  const bytes = lead + Math.ceil(hex.length / 2);
  return bytes === 32;
}

export interface PhoenixOrderInput {
  symbol: string;
  side: "buy" | "sell";
  baseUnits: number;
  authority: string;
  /** Same bounds as the web route: integer 1..5000, default 50. */
  maxSlippageBps?: number | undefined;
}

export interface PrepareTicketInput {
  id?: string | undefined;
  phoenix?: PhoenixOrderInput | undefined;
}

export type PrepareTicketResult =
  | {
      status: "prepared";
      /** UNSIGNED v0 transaction, base64. */
      txBase64: string;
      summary: UnsignedOrderTx["summary"];
      margin: MarginPreview;
      limits: TicketLimits;
      description: string;
      note: string;
    }
  | { status: "unavailable"; reason: string }
  | { status: "refused"; reason: string; dataMode?: DataMode };

/** Ledger files the summary reads; injected so tests need no real data dir. */
export interface LedgerPaths {
  /** Calibration backtest points (required: without it there is nothing to summarize). */
  calibration: string;
  /** Paper entries written by `record` (optional). */
  paper: string;
}

export const defaultLedgerPaths = (): LedgerPaths => ({
  calibration: calibrationLedgerPath(),
  paper: paperLedgerPath(),
});

export type LedgerSummaryResult =
  | {
      available: true;
      generatedAt: string;
      /** Ledger files the numbers were computed from. */
      sources: string[];
      /** Unreadable lines skipped while parsing (files are never modified). */
      skippedLines: number;
      summary: LedgerSummary;
      /** The same text `pnpm --filter @edge-desk/recorder report` prints. */
      report: string;
    }
  | { available: false; reason: string; command: string };

export interface Handlers {
  listIdeas(input?: ListIdeasInput): Promise<ListIdeasResult>;
  explainIdea(input: { id: string }): Promise<ExplainIdeaResult>;
  prepareTicket(input: PrepareTicketInput): Promise<PrepareTicketResult>;
  ledgerSummary(): Promise<LedgerSummaryResult>;
}

const ORDER_BUILDER_PENDING = "order builder lands in spec 003";
const SIGN_NOTE = "Sign in your wallet; this server never signs, holds keys or submits transactions.";
export const DEFAULT_MAX_SLIPPAGE_BPS = 50;
const PHOENIX_TIMEOUT_MS = 5_000;
const SYMBOL = /^[A-Z0-9]{1,16}$/;

/** Order plus margin preview from one set of Phoenix reads; injected so tests need no network. */
export type PhoenixBuilder = (
  input: BuildMarketOrderInput,
  options: { timeoutMs: number },
) => Promise<{ order: UnsignedOrderTx; margin: MarginPreview }>;

export const defaultPhoenixBuilder: PhoenixBuilder = (input, { timeoutMs }) =>
  buildOrderTicket(input, { rpcUrl: process.env.SOLANA_RPC_URL || DEFAULT_SOLANA_RPC_URL, timeoutMs });

/** Ticket limits from env, mirroring apps/web/lib/ticket-route.ts limitsFromEnv. */
export function ticketLimitsFromEnv(env: Record<string, string | undefined>): TicketLimits {
  const num = (v: string | undefined, ok: (n: number) => boolean, dflt: number) => {
    const n = v === undefined || v === "" ? Number.NaN : Number(v);
    return Number.isFinite(n) && ok(n) ? n : dflt;
  };
  return {
    maxNotionalUsd: num(env.TICKET_MAX_NOTIONAL_USD, (n) => n > 0, DEFAULT_TICKET_LIMITS.maxNotionalUsd),
    maxSlippageBps: num(
      env.TICKET_MAX_SLIPPAGE_BPS,
      (n) => Number.isInteger(n) && n >= 1 && n <= 5000,
      DEFAULT_TICKET_LIMITS.maxSlippageBps,
    ),
    ttlMs: DEFAULT_TICKET_LIMITS.ttlMs,
  };
}

/** Exact decimal text for the SDK (no float noise). */
const toDecimalText = (v: number): string =>
  v.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 12 });

async function preparePhoenix(
  p: PhoenixOrderInput,
  build: PhoenixBuilder,
  limits: TicketLimits,
): Promise<PrepareTicketResult> {
  const refuse = (reason: string): PrepareTicketResult => ({ status: "refused", reason });
  if (!SYMBOL.test(p.symbol)) return refuse("symbol must be 1-16 characters A-Z or 0-9");
  if (p.side !== "buy" && p.side !== "sell") return refuse("side must be buy or sell");
  if (!Number.isFinite(p.baseUnits) || p.baseUnits <= 0 || p.baseUnits > 1e12) {
    return refuse("baseUnits must be a positive number up to 1e12");
  }
  if (!isPublicKey(p.authority)) return refuse("authority must be a base58 32-byte Solana public key");
  const maxSlippageBps = p.maxSlippageBps ?? Math.min(DEFAULT_MAX_SLIPPAGE_BPS, limits.maxSlippageBps);
  if (!Number.isInteger(maxSlippageBps) || maxSlippageBps < 1 || maxSlippageBps > 5000) {
    return refuse("maxSlippageBps must be an integer from 1 to 5000");
  }
  if (maxSlippageBps > limits.maxSlippageBps) {
    return refuse(`slippage is above the ${limits.maxSlippageBps} bps limit`);
  }

  let built: Awaited<ReturnType<PhoenixBuilder>>;
  try {
    built = await build(
      {
        authority: p.authority,
        symbol: p.symbol,
        side: p.side === "buy" ? "long" : "short",
        baseUnits: toDecimalText(p.baseUnits),
        maxSlippageBps,
      },
      { timeoutMs: PHOENIX_TIMEOUT_MS },
    );
  } catch (err) {
    const timeout =
      err instanceof PhoenixTimeoutError ||
      (err instanceof PhoenixOrderError && (err as { cause?: unknown }).cause instanceof PhoenixTimeoutError);
    if (timeout) return { status: "unavailable", reason: "Phoenix or the Solana RPC did not answer in time" };
    if (err instanceof PhoenixOrderError) {
      if (err.code === "invalid-input" || err.code === "unknown-symbol") {
        return refuse(err.message);
      }
      return {
        status: "unavailable",
        reason: `${err.code}: ${err.message}${err.onboarding ? ` (${err.onboarding})` : ""}`,
      };
    }
    return { status: "unavailable", reason: "could not reach Phoenix to build the order" };
  }

  const { order, margin } = built;
  const { summary, txBase64 } = order;
  const over = checkQuoteLimits(
    {
      notionalUsd: summary.baseUnits * Math.max(summary.markPriceUsd, summary.worstPriceUsd),
      maxSlippageBps: summary.maxSlippageBps,
      builtAtMs: Date.parse(summary.builtAt),
      expiresAtMs: Date.parse(summary.expiresAt),
    },
    limits,
  );
  if (over) return refuse(over.message);

  // The bytes themselves: one empty signature, paid by the caller, ComputeBudget + Phoenix only.
  try {
    const traderAccount = await traderAccountFor(p.authority);
    if (summary.traderAccount !== traderAccount) throw new TxCheckError("trader-account");
    // The summary against the request, then the bytes against the summary (same as the web route).
    const expected = expectedOrderFromSummary(summary, {
      symbol: p.symbol,
      side: p.side === "buy" ? "long" : "short",
      baseUnits: p.baseUnits,
      maxSlippageBps,
    });
    verifyOrderTx(txBase64, {
      feePayer: p.authority,
      traderAccount,
      phoenixProgramId: PHOENIX_PROGRAM_ID,
      order: expected.order,
      recentBlockhash: expected.recentBlockhash,
    });
  } catch {
    return {
      status: "unavailable",
      reason: "the built transaction failed its safety check; nothing returned",
    };
  }

  return {
    status: "prepared",
    txBase64,
    summary,
    margin,
    limits,
    description: `${p.side} ${p.baseUnits} ${p.symbol} on Phoenix, max slippage ${maxSlippageBps} bps, built ${summary.builtAt}, expires ${summary.expiresAt}. Unsigned; not simulated by this server.`,
    note: SIGN_NOTE,
  };
}

export function createHandlers(
  source: ScanSource = defaultSource,
  ledgerPaths: () => LedgerPaths = defaultLedgerPaths,
  phoenixBuilder: PhoenixBuilder = defaultPhoenixBuilder,
  ticketLimits: () => TicketLimits = () => ticketLimitsFromEnv(process.env),
): Handlers {
  const find = async (id: string) => {
    const env = await source();
    const idea = env.ideas.find((i) => i.id === id);
    if (!idea) throw new Error(`no idea with id "${id}" in the current scan`);
    return { env, idea };
  };

  return {
    async listIdeas({ minNetEdge, actionableOnly, limit } = {}) {
      const env = await source();
      let ideas = env.ideas;
      if (actionableOnly) ideas = ideas.filter((i) => i.actionable);
      if (minNetEdge !== undefined)
        ideas = ideas.filter((i) => i.netEdge !== null && i.netEdge >= minNetEdge);
      if (limit !== undefined) ideas = ideas.slice(0, limit);
      return {
        dataMode: env.dataMode,
        generatedAt: env.generatedAt,
        notes: env.notes,
        coverage: env.coverage,
        errors: env.errors,
        count: ideas.length,
        ideas,
      };
    },

    async explainIdea({ id }) {
      const { env, idea } = await find(id);
      return { dataMode: env.dataMode, generatedAt: env.generatedAt, notes: env.notes, idea };
    },

    async prepareTicket({ id, phoenix }) {
      if (id !== undefined && phoenix !== undefined) {
        return { status: "refused", reason: "pass either id or phoenix, not both" };
      }
      if (phoenix) return preparePhoenix(phoenix, phoenixBuilder, ticketLimits());
      if (id === undefined) return { status: "refused", reason: "pass an idea id or a phoenix order" };
      const { env, idea } = await find(id);
      if (env.dataMode === "fixture" || idea.dataMode === "fixture") {
        return {
          status: "refused",
          dataMode: "fixture",
          reason:
            "fixture idea: built from hand-made World data, never tradable (set WORLD_API_KEY for live data)",
        };
      }
      if (!idea.actionable) {
        return {
          status: "refused",
          dataMode: idea.dataMode,
          reason: `idea is not actionable (${idea.reason})`,
        };
      }
      return { status: "unavailable", reason: ORDER_BUILDER_PENDING };
    },

    async ledgerSummary() {
      const paths = ledgerPaths();
      const calibration = await readLedgerText(paths.calibration);
      if (calibration === "") {
        return {
          available: false,
          reason: `no calibration ledger at ${displayPath(paths.calibration)} (missing or empty); no performance claim without ledger entries`,
          command: CALIBRATE_COMMAND,
        };
      }
      const paper = await readLedgerText(paths.paper);
      const sources =
        paper === ""
          ? [displayPath(paths.calibration)]
          : [displayPath(paths.calibration), displayPath(paths.paper)];
      const { events, skipped } = parseLedger(paper === "" ? calibration : `${calibration}\n${paper}`);
      const summary = summarizeLedger(events);
      return {
        available: true,
        generatedAt: new Date().toISOString(),
        sources,
        skippedLines: skipped.length,
        summary,
        report: formatReport(summary, skipped.length, sources.join(" + ")),
      };
    },
  };
}

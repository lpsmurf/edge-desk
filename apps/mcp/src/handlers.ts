// Tool handlers shared by the MCP server and the `edge` CLI. Read-only: nothing here signs or submits.
import { createHash } from "node:crypto";
import {
  evaluateWorldMarket as coreEvaluateWorldMarket,
  type DataMode,
  type Evaluation,
  type Idea,
  type LedgerSummary,
  type PhoenixReference,
  parseLedger,
  realizedVolAnnualized,
  summarizeLedger,
} from "@edge-desk/core";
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
  createPhoenixReader,
  DEFAULT_SOLANA_RPC_URL,
  type MarginPreview,
  PHOENIX_PROGRAM_ID,
  PhoenixOrderError,
  PhoenixTimeoutError,
  traderAccountFor,
  type UnsignedOrderTx,
} from "@edge-desk/venue-phoenix";
import { parseWorldMcpSnapshot, type WorldMarketSnapshot } from "@edge-desk/venue-world";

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

export interface EvaluateWorldInput {
  /** Raw `world_get_markets` output for one market, passed by the agent. */
  market: unknown;
  /** Raw `world_orderbook` output, passed by the agent. */
  orderbook: unknown;
  /** ISO time the agent read the two World outputs. */
  read_at: string;
  stakeUsd: number;
  bankrollUsd?: number | undefined;
  kellyFraction?: number | undefined;
}

export type EvaluateWorldResult =
  | {
      ok: true;
      evaluationId: string;
      inputHash: string;
      evaluation: Evaluation;
      snapshotSource: WorldMarketSnapshot["source"];
      notes: string[];
    }
  | { ok: false; reason: string };

export interface StoredEvaluation {
  inputHash: string;
  evaluation: Evaluation;
  snapshot: WorldMarketSnapshot;
  createdAtMs: number;
}

/** Live reference for one asset (spot + realized vol); injected so tests need no network. */
export type ReferenceSource = (
  asset: string,
  nowMs: number,
  opts?: { openTimeMs?: number },
) => Promise<PhoenixReference>;

/** Max relative gap between World's open price and Phoenix's close at the open minute. */
const OPEN_PRICE_TOLERANCE = 0.01;

const CANDLE_MS = 60_000;
const MAX_CANDLE_AGE_MS = 120_000;
const VOL_LOOKBACK = 120;
const REFERENCE_TIMEOUT_MS = 5_000;
export const EVALUATION_TTL_MS = 5 * 60_000;
export const EVALUATION_MAX_ENTRIES = 500;

/**
 * Live Phoenix mark plus realized vol from the last 120 closed 1m candles, the same inputs and
 * checks as the scan (core fairValueUpDown): at least 3 final candles, no gap, newest ended <= 120 s ago.
 */
export const defaultReferenceSource: ReferenceSource = async (asset, nowMs, refOpts) => {
  const reader = createPhoenixReader();
  const signal = AbortSignal.timeout(REFERENCE_TIMEOUT_MS);
  const opts = { signal, deadlineAt: Date.now() + REFERENCE_TIMEOUT_MS };
  const [snapshot, candles] = await Promise.all([
    reader.getMarketSnapshot(asset, opts),
    reader.getRecentCandles(asset, "1m", VOL_LOOKBACK, opts),
  ]);
  if (candles.some((c) => c.isFinal && c.t + CANDLE_MS > nowMs + CLOCK_SKEW_MS)) {
    throw new Error(`1m candles for ${asset} end in the future`);
  }
  const markAtMs = Date.parse(snapshot.fetchedAt);
  if (!Number.isFinite(markAtMs) || markAtMs > nowMs + CLOCK_SKEW_MS) {
    throw new Error(`Phoenix ${asset} mark time is missing or in the future`);
  }
  const used = candles.filter((c) => c.isFinal).slice(-VOL_LOOKBACK);
  const newest = used[used.length - 1];
  if (used.length < 3 || !newest) throw new Error(`fewer than 3 closed 1m candles for ${asset}`);
  if (nowMs - (newest.t + CANDLE_MS) > MAX_CANDLE_AGE_MS)
    throw new Error(`1m candles for ${asset} are stale`);
  for (let i = 1; i < used.length; i++) {
    if ((used[i]?.t ?? Number.NaN) - (used[i - 1]?.t ?? Number.NaN) !== CANDLE_MS) {
      throw new Error(`gap in the 1m candles for ${asset}`);
    }
  }
  return {
    spotUsd: snapshot.markPrice,
    sigmaAnnual: realizedVolAnnualized(
      used.map((c) => c.c),
      1,
    ),
    readAtMs: markAtMs,
    ...openRef(used, refOpts?.openTimeMs),
    source: `Phoenix ${asset} mark + realized vol (last ${used.length} closed 1m candles)`,
  };
};

/** Close of the final 1m candle that ends exactly at the open time, if it is in the lookback. */
function openRef(candles: readonly { t: number; c: number }[], openTimeMs?: number): { openRefUsd?: number } {
  if (openTimeMs === undefined) return {};
  const c = candles.find((k) => k.t + CANDLE_MS === openTimeMs);
  return c && Number.isFinite(c.c) && c.c > 0 ? { openRefUsd: c.c } : {};
}

/** Exactly one "<ASSET>/USD" pair named in the settlement source, and it is this asset (rejects WBTC/USD, lists). */
export function settlementNamesOnly(source: string, asset: string): boolean {
  const pairs = source.match(/[A-Za-z0-9]+\/USD\b/g) ?? [];
  return pairs.length > 0 && pairs.every((pair) => pair === `${asset}/USD`);
}

/** Tolerated clock difference between this machine and data timestamps. */
const CLOCK_SKEW_MS = 5_000;

const SUPPORTED_ASSETS = new Set(["BTC", "ETH", "SOL", "HYPE", "XRP"]);

/** Asset from a World ticker "WX<ASSET>...", e.g. WXBTC60M-... -> BTC; null if unknown. */
export function assetFromTicker(ticker: string): string | null {
  const m = /^WX([A-Z]+?)(?=\d|YR|-|$)/.exec(ticker);
  return m?.[1] && SUPPORTED_ASSETS.has(m[1]) ? m[1] : null;
}

/** JSON with sorted object keys and undefined dropped, so equal inputs hash equally. */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJson(x ?? null)).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

export interface Handlers {
  evaluateWorldMarket(input: EvaluateWorldInput): Promise<EvaluateWorldResult>;
  /** A stored evaluation by id, or undefined when unknown or older than 5 minutes. */
  getEvaluation(id: string, nowMs?: number): StoredEvaluation | undefined;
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
  referenceSource: ReferenceSource = defaultReferenceSource,
  clock: () => number = Date.now,
): Handlers {
  const evaluations = new Map<string, StoredEvaluation>();
  const getEvaluation = (id: string, nowMs: number = clock()): StoredEvaluation | undefined => {
    const e = evaluations.get(id);
    if (!e) return undefined;
    if (nowMs - e.createdAtMs > EVALUATION_TTL_MS) {
      evaluations.delete(id);
      return undefined;
    }
    return e;
  };

  const find = async (id: string) => {
    const env = await source();
    const idea = env.ideas.find((i) => i.id === id);
    if (!idea) throw new Error(`no idea with id "${id}" in the current scan`);
    return { env, idea };
  };

  return {
    getEvaluation,

    async evaluateWorldMarket({ market, orderbook, read_at, stakeUsd, bankrollUsd, kellyFraction }) {
      const nowMs = clock();
      if (!Number.isFinite(stakeUsd) || stakeUsd <= 0 || stakeUsd > 1000) {
        return { ok: false, reason: "stakeUsd must be greater than 0 and at most 1000" };
      }
      if (bankrollUsd !== undefined && !(Number.isFinite(bankrollUsd) && bankrollUsd > 0)) {
        return { ok: false, reason: "bankrollUsd must be positive" };
      }
      if (kellyFraction !== undefined && !(kellyFraction > 0 && kellyFraction <= 1)) {
        return { ok: false, reason: "kellyFraction must be in (0, 1]" };
      }
      const parsed = parseWorldMcpSnapshot({ market, orderbook, read_at }, { nowMs });
      if (!parsed.ok) return { ok: false, reason: parsed.reason };
      const snapshot = parsed.snapshot;
      const asset = assetFromTicker(snapshot.ticker);
      if (asset === null) return { ok: false, reason: `unsupported asset for ticker ${snapshot.ticker}` };
      // The Phoenix reference is chosen by asset, so every asset hint in the payload must agree.
      if (assetFromTicker(snapshot.eventTicker) !== asset) {
        return { ok: false, reason: `event ticker ${snapshot.eventTicker} disagrees with asset ${asset}` };
      }
      if (!snapshot.settlementSource || !settlementNamesOnly(snapshot.settlementSource, asset)) {
        return { ok: false, reason: `settlement source does not name ${asset}/USD` };
      }

      let reference: PhoenixReference;
      try {
        reference = await referenceSource(asset, nowMs, { openTimeMs: snapshot.openTimeSec * 1000 });
      } catch (err) {
        return {
          ok: false,
          reason: `Phoenix reference unavailable for ${asset}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      const params = {
        stakeUsd,
        ...(bankrollUsd === undefined ? {} : { bankrollUsd }),
        ...(kellyFraction === undefined ? {} : { kellyFraction }),
      };
      // Re-sample the clock: the Phoenix fetch takes time, and freshness and the settlement-window
      // check must use the time the evaluation is actually made.
      const evalNowMs = clock();
      if (reference.readAtMs > evalNowMs + CLOCK_SKEW_MS) {
        return { ok: false, reason: `Phoenix reference for ${asset} is timestamped in the future` };
      }
      const evaluation = coreEvaluateWorldMarket(snapshot, reference, { ...params, nowMs: evalNowMs });
      // Open price: cross-check against Phoenix at the open minute when available. A large gap means the
      // payload is for another hour or wrong; with no check at all, no stake is suggested.
      let phoenixOpenChecked = false;
      if (snapshot.openPriceUsd !== undefined && reference.openRefUsd !== undefined) {
        const gap = Math.abs(snapshot.openPriceUsd / reference.openRefUsd - 1);
        if (gap > OPEN_PRICE_TOLERANCE) {
          return {
            ok: false,
            reason: `open price ${snapshot.openPriceUsd} is ${(gap * 100).toFixed(2)}% from Phoenix ${asset} at the open minute (${reference.openRefUsd})`,
          };
        }
        phoenixOpenChecked = true;
      }
      if (snapshot.kind === "updown" && !phoenixOpenChecked) {
        evaluation.reasons.push(
          "open price not cross-checked against Phoenix (open minute outside candle window)",
        );
        if (snapshot.openPriceVerified !== true) {
          evaluation.suggestedStakeUsd = 0;
          evaluation.reasons.push("stake withheld: open price unverified");
        }
      }

      const inputHash = createHash("sha256")
        .update(canonicalJson({ snapshot, reference, params }))
        .digest("hex");
      const evaluationId = `ev_${inputHash.slice(0, 16)}`;
      // Re-insert so the entry is the newest; evict the oldest beyond the cap.
      evaluations.delete(evaluationId);
      evaluations.set(evaluationId, { inputHash, evaluation, snapshot, createdAtMs: evalNowMs });
      for (const [id, e] of evaluations) {
        if (evaluations.size <= EVALUATION_MAX_ENTRIES && evalNowMs - e.createdAtMs <= EVALUATION_TTL_MS)
          break;
        evaluations.delete(id);
      }
      return {
        ok: true,
        evaluationId,
        inputHash,
        evaluation,
        snapshotSource: snapshot.source,
        notes: [
          "World data was passed by the agent and is not verified by Edge Desk; Phoenix was read live.",
          "Nothing is signed or traded by this evaluation.",
        ],
      };
    },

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

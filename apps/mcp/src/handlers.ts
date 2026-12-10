// Tool handlers shared by the MCP server and the `edge` CLI. Read-only: nothing here signs or submits.
import { createHash, randomBytes } from "node:crypto";
import {
  type BookExposure,
  type BookLine,
  type BookLineInput,
  type BookLineModel,
  bookExposure,
  bridgeExtremes,
  type CandleBridge,
  checkWorldOrder as coreCheckWorldOrder,
  evaluateWorldMarket as coreEvaluateWorldMarket,
  type DataMode,
  type Evaluation,
  evaluateWorldSportsMarket,
  FRESHNESS_LIMITS_MS,
  type Idea,
  isWorldSportsTicker,
  JUMP_RISK_WARNING,
  type LedgerSummary,
  LONG_VOL_WINDOW_HOURS,
  longWindowVolAnnualized,
  type PhoenixReference,
  parseLedger,
  type QuoteParams,
  realizedVolAnnualized,
  type SportsReference,
  type SuggestedQuotes,
  suggestQuotes,
  summarizeLedger,
  validateLedgerEvent,
  type WorldFillEvent,
  type WorldFillFlag,
  type WorldGame,
  worldDataStaleReason,
  type YtdExtreme,
} from "@edge-desk/core";
import {
  CALIBRATE_COMMAND,
  type Coverage,
  calibrationLedgerPath,
  displayPath,
  type Envelope,
  formatReport,
  MAX_WORLD_PROTOCOL_FEE_PER_CONTRACT,
  openLedgerWriter,
  paperLedgerPath,
  protocolFeeFromEnv,
  readLedgerText,
  runScan,
  type SourceError,
} from "@edge-desk/recorder";
import {
  checkPhoenixQuote,
  checkPhoenixSize,
  DEFAULT_TICKET_LIMITS,
  expectedOrderFromSummary,
  HARD_MAX_NOTIONAL_USD,
  isPublicKey,
  isSignature,
  pinnedPhoenixMarket,
  type TicketLimits,
  TxCheckError,
  verifyOrderTx,
} from "@edge-desk/ticket";
import {
  buildWorldOrderTicket,
  type WorldBuyOutcomeArgs,
  WorldOrderError,
  type WorldOrderTicket,
  worldBuyOutcomeArgs,
  worldOrderLimitsFromEnv,
} from "@edge-desk/ticket/world-order";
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
import {
  createPolymarketClient,
  fetchSportsReference,
  type SportsReferenceResult,
} from "@edge-desk/venue-polymarket";
import {
  parseWorldGameEvent,
  parseWorldMcpSnapshot,
  parseWorldPositions,
  WORLD_POSITIONS_MAX_AGE_MS,
  type WorldMarketSnapshot,
  type WorldPositionsBook,
  worldSportsRules,
} from "@edge-desk/venue-world";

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
      /** Hosted server only: the paper ledger is not served (spec 029). */
      paper?: string;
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
  /** Barrier markets: year-to-date low/high with its source and ISO observation time (never inferred). */
  ytdExtreme?: YtdExtremeInput | undefined;
  /** Sports game markets: the raw World event (world_get_events entry) the market belongs to. */
  event?: unknown;
}

export interface YtdExtremeInput {
  kind: "low" | "high";
  valueUsd: number;
  source: string;
  observedAt: string;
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

export interface SuggestWorldQuotesInput {
  /** Raw `world_get_markets` output for one market, passed by the agent. */
  market: unknown;
  /** Raw `world_orderbook` output, passed by the agent. */
  orderbook: unknown;
  /** ISO time the agent read the two World outputs. */
  read_at: string;
  /** Signed YES contracts held (negative = short YES / long NO). */
  inventory: number;
  params?: { [K in keyof QuoteParams]?: QuoteParams[K] | undefined } | undefined;
}

export type SuggestWorldQuotesResult =
  | {
      ok: true;
      ticker: string;
      /** "World 42/71, Edge Desk 54/58" (YES bid/ask in cents). */
      comparison: string;
      fair: {
        yes: number;
        method: "updown-lognormal-twap";
        /** Phoenix minus Chainlink at the open minute, USD; null when unknown (fair then unadjusted). */
        basisUsd: number | null;
        inputs: { S: number; K: number; tauSec: number; sigmaAnnual: number; twapSec: number };
        source: string;
        readAt: string;
      };
      quotes: SuggestedQuotes;
      world: {
        yesBid: number | null;
        yesAsk: number | null;
        noBid: number | null;
        noAsk: number | null;
        source: string;
        /** Older side's book time, ISO; null when World sent no book. */
        bookAt: string | null;
        readAt: string;
      };
      notes: string[];
    }
  | { ok: false; reason: string };

export interface StoredEvaluation {
  inputHash: string;
  evaluation: Evaluation;
  snapshot: WorldMarketSnapshot;
  createdAtMs: number;
  /** When the Phoenix reference behind this evaluation was read. */
  referenceReadAtMs: number;
  /** Barrier markets: the YTD extreme used, carried into the ticket so check_world_order re-uses it. */
  ytdExtreme?: YtdExtreme;
  /** Barrier markets: the Phoenix 1m bridge from the YTD reading to the evaluation. */
  bridge?: CandleBridge;
  /** Sports markets (spec 016): priced from Polymarket, display only, never turned into a ticket. */
  sports?: true;
}

/** Live Polymarket reference for one World game; injected so tests need no network. */
export type SportsReferenceSource = (game: WorldGame) => Promise<SportsReferenceResult>;

let polymarketClient: ReturnType<typeof createPolymarketClient> | undefined;
export const defaultSportsReferenceSource: SportsReferenceSource = (game) => {
  polymarketClient ??= createPolymarketClient();
  return fetchSportsReference(polymarketClient, game);
};

export const SPORTS_NO_TICKET =
  "sports evaluations are display only (spec 016): no World ticket is prepared from a Polymarket reference";

/** Live reference for one asset (spot + realized vol); injected so tests need no network. */
export type ReferenceSource = (
  asset: string,
  nowMs: number,
  opts?: { openTimeMs?: number; longVol?: boolean; bridgeFromMs?: number; signal?: AbortSignal },
) => Promise<PhoenixReference>;

/** Per-call options from the MCP request: its AbortSignal fires on cancellation or stdin EOF. */
export interface CallOptions {
  signal?: AbortSignal;
}

/** The read timeout, combined with the caller's cancellation signal when there is one. */
const readSignal = (signal?: AbortSignal): AbortSignal =>
  signal === undefined
    ? AbortSignal.timeout(REFERENCE_TIMEOUT_MS)
    : AbortSignal.any([AbortSignal.timeout(REFERENCE_TIMEOUT_MS), signal]);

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
  if (refOpts?.longVol) return longVolReference(asset, nowMs, refOpts.bridgeFromMs, refOpts.signal);
  const reader = createPhoenixReader();
  const signal = readSignal(refOpts?.signal);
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

const HOUR_MS = 3_600_000;
/** The newest closed 1h candle must have ended within this (one bar plus slack). */
const MAX_HOURLY_CANDLE_AGE_MS = 2 * HOUR_MS;

/**
 * Live Phoenix mark plus long-window realized vol (spec 013 FR-002): the last 14 days of closed 1h
 * candles (337 closes), gap-free, newest ended <= 2 h ago. For barrier markets over days to months.
 */
async function longVolReference(
  asset: string,
  nowMs: number,
  bridgeFromMs?: number,
  cancel?: AbortSignal,
): Promise<PhoenixReference> {
  const reader = createPhoenixReader();
  const signal = readSignal(cancel);
  const opts = { signal, deadlineAt: Date.now() + REFERENCE_TIMEOUT_MS };
  const need = LONG_VOL_WINDOW_HOURS + 1;
  const [snapshot, candles] = await Promise.all([
    reader.getMarketSnapshot(asset, opts),
    reader.getRecentCandles(asset, "1h", need + 1, opts),
  ]);
  if (candles.some((c) => c.isFinal && c.t + HOUR_MS > nowMs + CLOCK_SKEW_MS)) {
    throw new Error(`1h candles for ${asset} end in the future`);
  }
  const markAtMs = Date.parse(snapshot.fetchedAt);
  if (!Number.isFinite(markAtMs) || markAtMs > nowMs + CLOCK_SKEW_MS) {
    throw new Error(`Phoenix ${asset} mark time is missing or in the future`);
  }
  const used = candles.filter((c) => c.isFinal).slice(-need);
  const newest = used[used.length - 1];
  if (used.length < need || !newest) {
    throw new Error(`fewer than ${need} closed 1h candles for ${asset} (14 days needed)`);
  }
  if (nowMs - (newest.t + HOUR_MS) > MAX_HOURLY_CANDLE_AGE_MS)
    throw new Error(`1h candles for ${asset} are stale`);
  for (let i = 1; i < used.length; i++) {
    if ((used[i]?.t ?? Number.NaN) - (used[i - 1]?.t ?? Number.NaN) !== HOUR_MS) {
      throw new Error(`gap in the 1h candles for ${asset}`);
    }
  }
  const vol = longWindowVolAnnualized(used.map((c) => c.c));
  const bridge =
    bridgeFromMs === undefined ? undefined : await phoenixBridge(reader, asset, bridgeFromMs, nowMs, opts);
  return {
    spotUsd: snapshot.markPrice,
    sigmaAnnual: vol.sigmaAnnual,
    readAtMs: markAtMs,
    volWindow: vol.window,
    ...(bridge === undefined ? {} : { bridge }),
    source: `Phoenix ${asset} mark + realized vol (${vol.window}, ending ${new Date(newest.t + HOUR_MS).toISOString()})`,
  };
}

/**
 * Phoenix 1m candles (paged, forming minute included) from the YTD observation time to now, folded by
 * core bridgeExtremes. A failed fetch is an incomplete bridge (stake withheld), never a silent pass.
 */
async function phoenixBridge(
  reader: ReturnType<typeof createPhoenixReader>,
  asset: string,
  fromMs: number,
  nowMs: number,
  opts: { signal: AbortSignal; deadlineAt: number },
): Promise<CandleBridge> {
  const source = `Phoenix ${asset} 1m candles`;
  const incomplete = (reason: string): CandleBridge => ({
    fromMs,
    toMs: nowMs,
    barMs: CANDLE_MS,
    coveredToMs: null,
    complete: false,
    reason,
    low: null,
    high: null,
    bars: 0,
    source,
  });
  try {
    const startMs = Math.floor(fromMs / CANDLE_MS) * CANDLE_MS;
    const candles = await reader.getCandlesRange(asset, "1m", startMs, nowMs + CANDLE_MS, opts);
    if (candles.some((c) => c.t > nowMs + CLOCK_SKEW_MS)) return incomplete("1m candles start in the future");
    return bridgeExtremes(candles, fromMs, nowMs, source);
  } catch (err) {
    return incomplete(`Phoenix 1m candles unavailable: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * How an evaluation was priced, including whether the open-minute basis was applied. A ticket is only
 * re-checked by the same method: e.g. basis at prepare but none at check (open reference gone) refuses.
 */
export function pricingMethod(ev: Evaluation): string {
  const f = ev.fair;
  if (f === null) return "none";
  if (f.method === "barrier-touch") return `barrier-touch; ${f.model}`;
  if (f.method === "devig-proportional") return `devig-proportional; Polymarket ${f.reference.slug}`;
  return `${f.method}; ${f.basis === null ? "no basis" : `basis: ${f.basis.method}`}`;
}

const ISO_WITH_ZONE = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;

/** Validates the agent-passed YTD extreme; returns it in core's shape or a refusal reason. */
export function parseYtdExtreme(
  y: YtdExtremeInput | undefined,
): { ok: true; value: YtdExtreme | undefined } | { ok: false; reason: string } {
  if (y === undefined) return { ok: true, value: undefined };
  if (y.kind !== "low" && y.kind !== "high")
    return { ok: false, reason: "ytdExtreme.kind must be low or high" };
  if (
    !(typeof y.valueUsd === "number" && Number.isFinite(y.valueUsd) && y.valueUsd > 0 && y.valueUsd < 1e9)
  ) {
    return { ok: false, reason: "ytdExtreme.valueUsd must be a positive USD price" };
  }
  if (typeof y.source !== "string" || y.source.trim() === "" || y.source.length > 200) {
    return { ok: false, reason: "ytdExtreme.source must be 1-200 characters" };
  }
  // Strict ISO 8601 with Z or an explicit offset: Date.parse alone accepts machine-local and loose forms.
  const observedAtMs =
    typeof y.observedAt === "string" && ISO_WITH_ZONE.test(y.observedAt)
      ? Date.parse(y.observedAt)
      : Number.NaN;
  if (!Number.isFinite(observedAtMs)) {
    return {
      ok: false,
      reason:
        "ytdExtreme.observedAt must be ISO 8601 with Z or an explicit offset, e.g. 2026-12-03T09:30:00Z",
    };
  }
  return { ok: true, value: { kind: y.kind, valueUsd: y.valueUsd, source: y.source.trim(), observedAtMs } };
}

export const WORLD_TICKET_MAX_ENTRIES = 200;
/** Tickets stay readable this long after expiry, so a late PayBox approval can still be recorded. */
export const WORLD_TICKET_RETAIN_AFTER_EXPIRY_MS = 60 * 60_000;
/** World protocol fee above this per contract is treated as a typo (shared with the scan's config). */
export { MAX_WORLD_PROTOCOL_FEE_PER_CONTRACT };

export const WORLD_ORDER_INSTRUCTION =
  "Show this ticket to the user. Only after their explicit go-ahead, call check_world_order with a fresh world_orderbook read, then submit world_buy_outcome ONCE with these arguments plus the user's credential_id, under an approval-gated grant; the user approves in PayBox. Never resubmit this ticket.";
const WORLD_CHECK_INSTRUCTION =
  "Still valid. If the user has given their explicit go-ahead, submit world_buy_outcome ONCE with payboxArgs plus the user's credential_id, under an approval-gated grant, then poll PayBox get_request and call record_world_fill. Never resubmit this ticket.";
/** PayBox only gets { market_mint, size, slippage_bps }; Edge Desk's price limits stop at approveBy. */
export const WORLD_PAYBOX_PRICE_WARNING =
  "PayBox fills at its price when you approve, within slippage_bps of PayBox's quote, not at this ticket's price. Approve in PayBox before approveBy or deny it; after that, Edge Desk's price check no longer applies.";
/** Evaluations that produced a ticket stay marked "used" this long (beyond any evaluation freshness). */
const WORLD_EVALUATION_USED_MS = 60 * 60_000;

const PAYBOX_REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT (cash per contract, 0–0.1). Unset = unverified, so no stake is
 * suggested. Invalid values are ignored with a note rather than guessed.
 */
export function worldProtocolFeeFromEnv(env: Record<string, string | undefined>): {
  fee: number | undefined;
  notes: string[];
} {
  const raw = env.EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT;
  if (raw === undefined || raw.trim() === "") return { fee: undefined, notes: [] };
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0 && n <= MAX_WORLD_PROTOCOL_FEE_PER_CONTRACT) {
    return {
      fee: n,
      notes: [`World protocol fee ${n} per contract from EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT`],
    };
  }
  return {
    fee: undefined,
    notes: [
      `EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT="${raw.slice(0, 32)}" ignored: must be a number from 0 to ${MAX_WORLD_PROTOCOL_FEE_PER_CONTRACT}; fee treated as unverified`,
    ],
  };
}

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

export type PrepareWorldOrderResult =
  | {
      status: "prepared";
      ticket: WorldOrderTicket;
      /** Tool the user's own session calls; Edge Desk never calls it. */
      payboxTool: "world_buy_outcome";
      /** Arguments for that tool; the user's session adds its own credential_id. */
      payboxArgs: WorldBuyOutcomeArgs;
      /** ISO time = ticket expiry; after it, Edge Desk's price check no longer applies. */
      approveBy: string;
      warning: typeof WORLD_PAYBOX_PRICE_WARNING;
      instruction: string;
      notes: string[];
    }
  | { status: "refused"; reason: string };

export interface CheckWorldOrderInput {
  ticketId: string;
  /** Fresh raw `world_get_markets` output for the ticket's market. */
  market: unknown;
  /** Fresh raw `world_orderbook` output. */
  orderbook: unknown;
  read_at: string;
}

export type CheckWorldOrderResult =
  | {
      status: "valid";
      ticketId: string;
      avgPrice: number;
      contracts: number;
      netEdgePerContract: number;
      payboxTool: "world_buy_outcome";
      payboxArgs: WorldBuyOutcomeArgs;
      expiresAt: string;
      /** ISO time = ticket expiry; after it, Edge Desk's price check no longer applies. */
      approveBy: string;
      warning: typeof WORLD_PAYBOX_PRICE_WARNING;
      instruction: string;
    }
  | { status: "refused"; reason: string };

export interface RecordWorldFillInput {
  ticketId: string;
  payboxRequestId?: string | undefined;
  txSignature?: string | undefined;
  filledContracts: number;
  avgPrice: number;
}

export type RecordWorldFillResult =
  | { status: "recorded"; event: WorldFillEvent; ledger: string }
  | { status: "refused"; reason: string };

export interface WorldBookExposureInput {
  /** Wallet the positions belong to; shown back for the user to confirm. */
  wallet: string;
  /** ISO time world_positions was read. */
  positionsReadAt: string;
  /** Normalized positions: [{ market, mint, side, contracts, source, readAt }] (see parseWorldPositions). */
  positions: unknown;
  /** Optional raw world_positions output: only address, as_of and coverage are used. */
  rawPositions?: unknown;
  /** Barrier markets: the YTD extreme per ticker (same shape as evaluate_world_market's ytdExtreme). */
  ytdExtremes?: Record<string, YtdExtremeInput> | undefined;
  /** Public key of the wallet that would sign the Phoenix hedge (fills prepare_ticket's authority). */
  phoenixAuthority?: string | undefined;
  /** Slippage for the suggested Phoenix leg; default min(50, ticket limit). */
  maxSlippageBps?: number | undefined;
}

/** A value behind a line, with its source and read time (constitution II). */
export interface SourcedValue {
  name: string;
  value: number;
  source: string;
  readAt: string;
}

export type WorldBookLine = BookLine & {
  title: string;
  kind: WorldMarketSnapshot["kind"];
  timeToCloseSec: number | null;
  position: { mint: string; source: string; readAt: string };
  inputs: SourcedValue[];
  notes: string[];
};

export type WorldBookExposureResult =
  | {
      ok: true;
      wallet: { address: string; confirm: string; hedgeSigner: string };
      /** verified: false when no world_positions coverage was passed; the hedge is then indicative only. */
      bookCompleteness: { verified: boolean; note: string };
      positionsReadAt: string;
      rawPositions?: WorldPositionsBook["raw"];
      spot: SourcedValue | null;
      lines: WorldBookLine[];
      net: Pick<BookExposure, "netDeltaBtc" | "netDeltaUsd" | "hedgeableDeltaBtc" | "hedgeableDeltaUsd">;
      /** null when no line is eligible for a hedge. */
      hedge:
        | (NonNullable<BookExposure["hedge"]> & {
            symbol: "BTC";
            lotSize: number;
            maxNotionalUsd: number;
            suggestionOnly: true;
            indicativeOnly: boolean;
          })
        | null;
      /** Exact arguments for the existing prepare_ticket (Phoenix leg); null when there is nothing to order. */
      prepareTicketArgs: { phoenix: PhoenixOrderInput | Omit<PhoenixOrderInput, "authority"> } | null;
      missing: string[];
      warning: string;
      notes: string[];
    }
  | { ok: false; reason: string };

export interface Handlers {
  evaluateWorldMarket(input: EvaluateWorldInput, call?: CallOptions): Promise<EvaluateWorldResult>;
  /** Advisory two-sided quotes around Edge Desk's fair, next to World's. Never places anything. */
  suggestWorldQuotes(input: SuggestWorldQuotesInput): Promise<SuggestWorldQuotesResult>;
  /** Evaluation → World order ticket + PayBox world_buy_outcome arguments. Never submits. */
  prepareWorldOrder(input: { evaluationId: string }): Promise<PrepareWorldOrderResult>;
  /** Re-walks a fresh World book (and a fresh Phoenix reference) against a ticket. */
  checkWorldOrder(input: CheckWorldOrderInput, call?: CallOptions): Promise<CheckWorldOrderResult>;
  /** BTC delta of a World book and a suggested Phoenix hedge. Read-only; builds nothing. */
  worldBookExposure(input: WorldBookExposureInput, call?: CallOptions): Promise<WorldBookExposureResult>;
  /** Appends a world-fill event to the paper ledger. */
  recordWorldFill(input: RecordWorldFillInput): Promise<RecordWorldFillResult>;
  /** A stored evaluation by id, or undefined when unknown or older than 5 minutes. */
  getEvaluation(id: string, nowMs?: number): StoredEvaluation | undefined;
  listIdeas(input?: ListIdeasInput): Promise<ListIdeasResult>;
  explainIdea(input: { id: string }): Promise<ExplainIdeaResult>;
  prepareTicket(input: PrepareTicketInput): Promise<PrepareTicketResult>;
  ledgerSummary(): Promise<LedgerSummaryResult>;
  /** Drops expired evaluations and tickets (the hosted server calls it on a timer). */
  sweep?(nowMs?: number): void;
  /** Drops every stored entry and returns its bytes to the shared budget (an evicted user). */
  dispose?(): void;
  /** Estimated bytes this instance keeps in its stores. */
  retainedBytes?(): number;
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
  // Price-independent size cap before any Phoenix read (audit A-1).
  const tooBig = checkPhoenixSize(p.symbol, p.baseUnits, limits);
  if (tooBig) return refuse(tooBig.message);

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
  // Size cap, mark vs oracle, and the notional at max(mark, oracle, worst) (same as the web route).
  const over = checkPhoenixQuote(summary, limits);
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

/** errno code of an fs error ("ENOENT"); never the message, which embeds absolute paths. */
function fsErrorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown error";
}

/** payboxRequestId / txSignature of every world-fill in the ledger text, keyed "rid:" / "sig:". */
function worldFillIds(text: string): Set<string> {
  const set = new Set<string>();
  for (const e of parseLedger(text).events) {
    if (e.type !== "world-fill") continue;
    if (e.payboxRequestId !== undefined) set.add(`rid:${e.payboxRequestId}`);
    if (e.txSignature !== undefined) set.add(`sig:${e.txSignature}`);
  }
  return set;
}

export type FreshEvaluation =
  | { ok: true; evaluation: Evaluation; reference: PhoenixReference; params: object; evalNowMs: number }
  | { ok: false; reason: string };

/** Asset checks on a parsed snapshot before a Phoenix reference is chosen by asset; null when it passes. */
export function snapshotAssetRefusal(snapshot: WorldMarketSnapshot): string | null {
  const asset = assetFromTicker(snapshot.ticker);
  if (asset === null) return `unsupported asset for ticker ${snapshot.ticker}`;
  // The Phoenix reference is chosen by asset, so every asset hint in the payload must agree.
  if (assetFromTicker(snapshot.eventTicker) !== asset) {
    return `event ticker ${snapshot.eventTicker} disagrees with asset ${asset}`;
  }
  if (!snapshot.settlementSource || !settlementNamesOnly(snapshot.settlementSource, asset)) {
    return `settlement source does not name ${asset}/USD`;
  }
  return null;
}

/** Core evaluation of a snapshot against an already-read Phoenix reference at `nowMs`. Synchronous. */
export function evaluateWithReference(
  snapshot: WorldMarketSnapshot,
  reference: PhoenixReference,
  params: { stakeUsd: number; bankrollUsd?: number; kellyFraction?: number; ytdExtreme?: YtdExtreme },
  protocolFeePerContract: number | undefined,
  nowMs: number,
): FreshEvaluation {
  const asset = assetFromTicker(snapshot.ticker) ?? "?";
  if (reference.readAtMs > nowMs + CLOCK_SKEW_MS) {
    return { ok: false, reason: `Phoenix reference for ${asset} is timestamped in the future` };
  }
  const evaluation = coreEvaluateWorldMarket(snapshot, reference, {
    ...params,
    ...(protocolFeePerContract === undefined ? {} : { protocolFeePerContract }),
    nowMs,
  });
  // Open price: cross-check against Phoenix at the open minute when available. A large gap means the
  // payload is for another hour or wrong. With no check at all, core withholds the stake (structured
  // stakeWithheld, so the re-check enforces it too) unless the subtitle verified the open price.
  if (snapshot.openPriceUsd !== undefined && reference.openRefUsd !== undefined) {
    const gap = Math.abs(snapshot.openPriceUsd / reference.openRefUsd - 1);
    if (gap > OPEN_PRICE_TOLERANCE) {
      return {
        ok: false,
        reason: `open price ${snapshot.openPriceUsd} is ${(gap * 100).toFixed(2)}% from Phoenix ${asset} at the open minute (${reference.openRefUsd})`,
      };
    }
  }
  return { ok: true, evaluation, reference, params, evalNowMs: nowMs };
}

export type WorldBookRef = { ok: true; ref: PhoenixReference } | { ok: false; reason: string };

/** One position after phase 1 of world_book_exposure: what was read for it, no time-based checks yet. */
export interface WorldBookItem {
  position: WorldPositionsBook["positions"][number];
  pre:
    | { kind: "no-exposure" | "unpriced"; reason: string }
    | { kind: "ref"; ref: WorldBookRef; ytd?: YtdExtreme };
}

export interface WorldBookPlan {
  book: WorldPositionsBook;
  items: WorldBookItem[];
  limits: TicketLimits;
  slip: number;
  lotSize: number;
  phoenixAuthority?: string;
  protocolFeePerContract?: number;
}

/**
 * Phase 2 of world_book_exposure: every time-dependent check (World read ages, World and Phoenix freshness,
 * bridge coverage and withheld inputs, time to close / TWAP eligibility), every evaluation and the hedge,
 * at one `nowMs`. Synchronous by design: nothing can age between the checks and the hedge.
 */
export function assembleWorldBook(plan: WorldBookPlan, nowMs: number): WorldBookExposureResult {
  const { book, items, limits, slip, lotSize, phoenixAuthority } = plan;
  const iso = (ms: number) => new Date(ms).toISOString();
  const phoenixLimitMs = FRESHNESS_LIMITS_MS.phoenix;
  const tooOld = (what: string, ms: number) =>
    nowMs - ms > WORLD_POSITIONS_MAX_AGE_MS
      ? `${what} is ${Math.round((nowMs - ms) / 1000)} s old at response time, limit ${WORLD_POSITIONS_MAX_AGE_MS / 1000} s: read world_positions again`
      : null;
  const ageRefusal =
    tooOld("positionsReadAt", book.readAtMs) ??
    (book.raw === undefined ? null : tooOld("world_positions.as_of", Date.parse(book.raw.asOf))) ??
    items.reduce<string | null>(
      (acc, it, i) => acc ?? tooOld(`positions[${i}].readAt`, it.position.readAtMs),
      null,
    );
  if (ageRefusal !== null) return { ok: false, reason: ageRefusal };

  // Every line and the hedge use the first spot read (position order).
  let bookSpot: PhoenixReference | undefined;
  for (const it of items) {
    if (it.pre.kind === "ref" && it.pre.ref.ok) {
      bookSpot = it.pre.ref.ref;
      break;
    }
  }

  type Rec = { extra: Omit<WorldBookLine, keyof BookLine>; model: BookLineModel; twapSec?: number };
  const recs: Rec[] = [];
  for (const { position: p, pre } of items) {
    const snap = p.snapshot;
    const extra: Omit<WorldBookLine, keyof BookLine> = {
      title: snap.title,
      kind: snap.kind,
      timeToCloseSec: (snap.closeTimeSec * 1000 - nowMs) / 1000,
      position: { mint: p.mint, source: p.source, readAt: iso(p.readAtMs) },
      inputs: [{ name: "contracts", value: p.contracts, source: p.source, readAt: iso(p.readAtMs) }],
      notes: [],
    };
    const add = (model: BookLineModel, twapSec?: number) =>
      recs.push({ extra, model, ...(twapSec === undefined ? {} : { twapSec }) });
    if (pre.kind !== "ref") {
      add({ kind: pre.kind, reason: pre.reason });
      continue;
    }
    if (!pre.ref.ok || bookSpot === undefined) {
      add({ kind: "unpriced", reason: pre.ref.ok ? "no Phoenix reference" : pre.ref.reason });
      continue;
    }
    const r = pre.ref.ref;
    const ref: PhoenixReference = {
      ...r,
      spotUsd: bookSpot.spotUsd,
      readAtMs: Math.min(r.readAtMs, bookSpot.readAtMs),
      source: r === bookSpot ? r.source : `${r.source}; spot from ${bookSpot.source}`,
    };
    const fresh = evaluateWithReference(
      snap,
      ref,
      { stakeUsd: 1, ...(pre.ytd === undefined ? {} : { ytdExtreme: pre.ytd }) },
      plan.protocolFeePerContract,
      nowMs,
    );
    if (!fresh.ok) {
      add({ kind: "unpriced", reason: fresh.reason });
      continue;
    }
    const ev = fresh.evaluation;
    extra.inputs.push(
      ...ev.inputs
        .filter((i) => !i.name.startsWith("World "))
        .map((i) => ({ name: i.name, value: i.value, source: i.source, readAt: iso(nowMs - i.ageMs) })),
    );
    if (ref.volWindow !== undefined) extra.notes.push(`volatility window: ${ref.volWindow}`);
    const why = ev.reasons.join("; ");
    const f = ev.fair;
    if (f === null) {
      add(
        /probably touched/.test(why) ? { kind: "touched", reason: why } : { kind: "unpriced", reason: why },
      );
      continue;
    }
    if (f.method === "barrier-touch" && f.alreadyTouched) {
      add({ kind: "touched", reason: why });
      continue;
    }
    // Only a fresh, actionable evaluation with every input check passed counts toward the hedge.
    if (ev.verdict === "stale") {
      add({ kind: "stale", reason: `stale: ${why}` });
      continue;
    }
    if (ev.verdict === "not-actionable" || ev.verdict === "unsupported") {
      add({ kind: "unpriced", reason: `${ev.verdict}: ${why}` });
      continue;
    }
    const withheld = ev.stakeWithheld ?? [];
    if (withheld.length > 0) {
      add({ kind: "withheld", reason: `inputs withheld: ${withheld.join("; ")}` });
      continue;
    }
    if (f.method === "barrier-touch") {
      add({
        kind: "barrier",
        input: {
          direction: f.inputs.direction,
          S: f.inputs.S,
          B: f.inputs.B,
          tauSec: f.inputs.tauSec,
          sigmaAnnual: f.inputs.sigmaAnnual,
          extremeSoFar: f.inputs.effectiveExtremeUsd,
        },
      });
    } else if (f.method === "updown-lognormal-twap") {
      // Delta w.r.t. raw Phoenix spot: S is raw spot, basis takes it to the adjusted spot evaluate prices with.
      add(
        {
          kind: "updown",
          input: {
            S: f.inputs.S,
            K: f.inputs.K,
            tauSec: f.inputs.tauSec,
            sigmaAnnual: f.inputs.sigmaAnnual,
            twapSec: f.inputs.twapSec,
            basis: f.basis === null ? 0 : -f.basis.usd,
          },
        },
        f.inputs.twapSec,
      );
    } else {
      add({ kind: "unpriced", reason: "no BTC exposure model for this market" });
    }
  }

  const lineInputs: BookLineInput[] = recs.map((r, i) => {
    const p = (items[i] as WorldBookItem).position;
    return {
      id: p.snapshot.ticker,
      side: p.side,
      contracts: p.contracts,
      timeToCloseSec: r.extra.timeToCloseSec,
      ...(r.twapSec === undefined ? {} : { twapSec: r.twapSec }),
      model: r.model,
    };
  });

  const verified = book.raw !== undefined;
  const completenessNote = verified
    ? "world_positions coverage checked (history and market data available, trades not truncated); its items were not read."
    : "BOOK COMPLETENESS UNVERIFIED: no raw world_positions coverage was passed, so positions may be missing. The hedge is indicative only and no prepare_ticket arguments are given.";
  const notes = [
    ...(verified ? [] : [completenessNote]),
    "World positions and markets were passed by the agent and are not verified by Edge Desk; Phoenix was read live.",
    "Deltas are per $1 move of the Phoenix BTC spot; deltaBtc is the equivalent BTC position, deltaUsd its USD value. Every line uses the same Phoenix spot.",
    `Every check (World read ages, freshness, bridge coverage, time to close) uses one time, ${iso(nowMs)}, taken after all Phoenix reads.`,
    "Only fresh, actionable lines with every input check passed and more than 10 min to close count toward the hedge.",
    `Hedge capped at the ticket limit $${limits.maxNotionalUsd} at the worst price (spot + ${slip} bps), as prepare_ticket checks it.`,
    "Margin and max leverage are checked by prepare_ticket's Phoenix margin preview (live leverage tiers, your collateral); this suggestion does not know your collateral.",
    "The Phoenix hedge is signed by phoenixAuthority, which may be a different wallet from the World wallet confirmed above.",
    "Nothing is built, signed or traded by this tool. A hedge goes through prepare_ticket and the Solflare hand-off unchanged.",
    ...book.notes,
  ];
  const missing: string[] = [];
  // prepare_ticket checks notional at the worst price (mark ± slippage): cap with that margin.
  const exposure = bookExposure(lineInputs, {
    spotUsd: bookSpot?.spotUsd ?? 1,
    lotSize,
    minSize: lotSize,
    maxNotionalUsd: limits.maxNotionalUsd / (1 + slip / 10_000),
  });
  const lines: WorldBookLine[] = exposure.lines.map((l, i) => ({ ...l, ...(recs[i] as Rec).extra }));
  const hedge = exposure.hedge;
  let prepareTicketArgs: Extract<WorldBookExposureResult, { ok: true }>["prepareTicketArgs"] = null;
  if (hedge !== null && hedge.side !== null && bookSpot !== undefined) {
    const ageMs = nowMs - bookSpot.readAtMs;
    if (!verified) {
      notes.push("No prepare_ticket arguments: book completeness unverified (pass rawPositions).");
    } else if (!(ageMs <= phoenixLimitMs)) {
      notes.push(
        `No prepare_ticket arguments: Phoenix spot is ${ageMs} ms old (limit ${phoenixLimitMs} ms); run again.`,
      );
    } else {
      const order = {
        symbol: "BTC",
        side: hedge.side === "long" ? ("buy" as const) : ("sell" as const),
        baseUnits: hedge.baseUnits,
        maxSlippageBps: slip,
      };
      if (phoenixAuthority === undefined)
        missing.push("phoenix.authority (public key of the signing wallet)");
      prepareTicketArgs = {
        phoenix: phoenixAuthority === undefined ? order : { ...order, authority: phoenixAuthority },
      };
    }
  }
  return {
    ok: true,
    wallet: {
      address: book.wallet,
      confirm: "Confirm with the user that this is the wallet they meant before acting on this book.",
      hedgeSigner:
        phoenixAuthority === undefined
          ? "not given: the Phoenix hedge needs the public key of the wallet that signs it"
          : phoenixAuthority === book.wallet
            ? `${phoenixAuthority} (same as the World wallet)`
            : `${phoenixAuthority} (differs from the World wallet: confirm with the user)`,
    },
    bookCompleteness: { verified, note: completenessNote },
    positionsReadAt: iso(book.readAtMs),
    ...(book.raw === undefined ? {} : { rawPositions: book.raw }),
    spot:
      bookSpot === undefined
        ? null
        : {
            name: "Phoenix BTC spot",
            value: bookSpot.spotUsd,
            source: bookSpot.source,
            readAt: iso(bookSpot.readAtMs),
          },
    lines,
    net: {
      netDeltaBtc: exposure.netDeltaBtc,
      netDeltaUsd: bookSpot === undefined ? 0 : exposure.netDeltaUsd,
      hedgeableDeltaBtc: exposure.hedgeableDeltaBtc,
      hedgeableDeltaUsd: bookSpot === undefined ? 0 : exposure.hedgeableDeltaUsd,
    },
    hedge:
      hedge === null
        ? null
        : {
            ...hedge,
            symbol: "BTC",
            lotSize,
            maxNotionalUsd: limits.maxNotionalUsd,
            suggestionOnly: true,
            indicativeOnly: !verified,
          },
    prepareTicketArgs,
    missing,
    warning: JUMP_RISK_WARNING,
    notes,
  };
}

/**
 * Options for the hosted (shared) server, spec 029. Every default keeps the local (stdio) behaviour.
 */
export interface HandlerOptions {
  /** "hash" (local): IDs are hashes of the inputs. "random" (hosted): unguessable per call, a capability only its caller holds. */
  idMode?: "hash" | "random";
  /** Stored evaluations kept (default EVALUATION_MAX_ENTRIES). */
  maxEvaluations?: number;
  /** World tickets kept (default WORLD_TICKET_MAX_ENTRIES). */
  maxTickets?: number;
  /** False: sports evaluations make no Polymarket request and return "no reference price". */
  polymarketEnabled?: boolean;
  /** True: list_ideas/explain_idea/prepare_ticket(id) refuse fixture data (never served on the hosted server). */
  liveIdeasOnly?: boolean;
  /** True: ledger_summary reads only the calibration ledger; the paper ledger is reported as not available. */
  calibrationOnly?: boolean;
  /** Largest estimated size of one stored evaluation or ticket (hosted); bigger ones are refused, not stored. */
  maxEntryBytes?: number;
  /** Retained-bytes budget shared by every handlers instance (hosted): stores refuse rather than exceed it. */
  budget?: RetainedBudget;
}

/** A retained-memory budget shared across handlers instances (one per user on the hosted server). */
export interface RetainedBudget {
  readonly maxBytes: number;
  usedBytes: number;
}

/**
 * Estimated bytes an entry keeps alive: its JSON length times this factor (V8 strings are up to 2 bytes
 * per character, plus object and map overhead). Deliberately pessimistic; it only feeds limits.
 */
export const RETAINED_BYTES_PER_CHAR = 3;
export const estimateRetainedBytes = (v: unknown): number =>
  (JSON.stringify(v)?.length ?? 0) * RETAINED_BYTES_PER_CHAR;

export const SESSION_RESET =
  "this session's stored results were cleared (the server frees idle sessions); run the step again";
export const ENTRY_TOO_LARGE =
  "evaluation too large to keep on this server: pass the World outputs unchanged";
export const BUDGET_FULL = "server memory budget is full: try again in a few minutes";

/** A Map that knows the estimated size of each entry and charges it to a shared budget. */
class SizedMap<V> extends Map<string, V> {
  private readonly sizes = new Map<string, number>();
  constructor(private readonly budget?: RetainedBudget) {
    super();
  }
  setSized(key: string, value: V, bytes: number): this {
    this.delete(key);
    super.set(key, value);
    this.sizes.set(key, bytes);
    if (this.budget) this.budget.usedBytes += bytes;
    return this;
  }
  override delete(key: string): boolean {
    const bytes = this.sizes.get(key);
    if (bytes !== undefined) {
      this.sizes.delete(key);
      if (this.budget) this.budget.usedBytes -= bytes;
    }
    return super.delete(key);
  }
  override clear(): void {
    for (const key of [...this.keys()]) this.delete(key);
  }
  get bytes(): number {
    let n = 0;
    for (const b of this.sizes.values()) n += b;
    return n;
  }
}

export const POLYMARKET_DISABLED = "Polymarket reference disabled on this server";
export const HOSTED_NO_PAPER_LEDGER = "not available on the hosted server";
export const FIXTURE_NOT_SERVED =
  "World live data is not available on this server (fixture data is not served)";

/** 16 random bytes, base64url, with a prefix: an unguessable ID. */
export const randomId = (prefix: string): string => `${prefix}${randomBytes(16).toString("base64url")}`;

export function createHandlers(
  source: ScanSource = defaultSource,
  ledgerPaths: () => LedgerPaths = defaultLedgerPaths,
  phoenixBuilder: PhoenixBuilder = defaultPhoenixBuilder,
  ticketLimits: () => TicketLimits = () => ticketLimitsFromEnv(process.env),
  referenceSource: ReferenceSource = defaultReferenceSource,
  clock: () => number = Date.now,
  env: Record<string, string | undefined> = process.env,
  sportsReference: SportsReferenceSource = defaultSportsReferenceSource,
  options: HandlerOptions = {},
): Handlers {
  const feeConfig = worldProtocolFeeFromEnv(env);
  const randomIds = options.idMode === "random";
  const maxEvaluations = options.maxEvaluations ?? EVALUATION_MAX_ENTRIES;
  const maxTickets = options.maxTickets ?? WORLD_TICKET_MAX_ENTRIES;
  const polymarketEnabled = options.polymarketEnabled ?? true;
  const budget = options.budget;
  const maxEntryBytes = options.maxEntryBytes ?? Number.POSITIVE_INFINITY;
  /** Null when an entry of this size may be stored, else the refusal. */
  const sizeRefusal = (bytes: number, sweepFirst: () => void): string | null => {
    // A disposed instance (evicted or swept from the hosted pool) stores nothing more: its bytes could
    // never be swept or released again.
    if (disposed) return SESSION_RESET;
    if (bytes > maxEntryBytes) return ENTRY_TOO_LARGE;
    if (budget === undefined || budget.usedBytes + bytes <= budget.maxBytes) return null;
    sweepFirst();
    return budget.usedBytes + bytes <= budget.maxBytes ? null : BUDGET_FULL;
  };
  /** "pending" = a record_world_fill call holds the ticket while it writes the ledger. */
  type TicketEntry = {
    ticket: WorldOrderTicket;
    yesMint: string;
    noMint: string;
    recorded: "no" | "pending" | "yes";
    /** Barrier markets: the YTD extreme from the evaluation, re-used by check_world_order. */
    ytdExtreme?: YtdExtreme;
    /** How the evaluation behind the ticket priced it; check_world_order refuses if the re-check differs. */
    pricingMethod: string;
  };
  const tickets = new SizedMap<TicketEntry>(budget);
  /** evaluationId -> { ticketId, usedAtMs }: one ticket per evaluation. */
  const usedEvaluations = new Map<string, { ticketId: string; usedAtMs: number }>();
  /** Drops tickets past retention (never one mid-record) and stale "used evaluation" marks. */
  const pruneTickets = (nowMs: number) => {
    for (const [id, t] of tickets) {
      if (t.recorded !== "pending" && nowMs - t.ticket.expiresAtMs > WORLD_TICKET_RETAIN_AFTER_EXPIRY_MS) {
        tickets.delete(id);
      }
    }
    for (const [id, u] of usedEvaluations) {
      if (nowMs - u.usedAtMs > WORLD_EVALUATION_USED_MS) usedEvaluations.delete(id);
    }
  };
  /**
   * Makes room for one more ticket by evicting only expired, not mid-record tickets (oldest first).
   * False when the store is full of live tickets: the caller refuses rather than evicting them.
   */
  const makeRoomForTicket = (nowMs: number): boolean => {
    for (const [id, t] of tickets) {
      if (tickets.size < maxTickets) break;
      if (t.recorded !== "pending" && nowMs >= t.ticket.expiresAtMs) tickets.delete(id);
    }
    return tickets.size < maxTickets;
  };
  /** payboxRequestId / txSignature already in the ledger, keyed "rid:" / "sig:"; loaded once per path. */
  let fillIds: { path: string; ids: Promise<Set<string>> } | undefined;
  const loadFillIds = (path: string): Promise<Set<string>> => {
    if (fillIds?.path !== path) {
      const ids = readLedgerText(path).then(worldFillIds);
      // A failed read is not cached: the next call retries (and refuses until it succeeds).
      ids.catch(() => {
        if (fillIds?.ids === ids) fillIds = undefined;
      });
      fillIds = { path, ids };
    }
    return fillIds.ids;
  };
  const preparedResult = (
    entry: TicketEntry,
    notes: string[],
  ): Extract<PrepareWorldOrderResult, { status: "prepared" }> => ({
    status: "prepared",
    ticket: entry.ticket,
    payboxTool: "world_buy_outcome",
    payboxArgs: worldBuyOutcomeArgs(entry.ticket),
    approveBy: new Date(entry.ticket.expiresAtMs).toISOString(),
    warning: WORLD_PAYBOX_PRICE_WARNING,
    instruction: WORLD_ORDER_INSTRUCTION,
    notes: [
      "Edge Desk never submits or signs, and never takes a PayBox credential_id.",
      `Expires ${new Date(entry.ticket.expiresAtMs).toISOString()}; size is atomic USDC (1e-6).`,
      ...notes,
    ],
  });

  /** Asset checks, a live Phoenix reference and the core evaluation for one parsed snapshot. */
  const evaluateSnapshot = async (
    snapshot: WorldMarketSnapshot,
    params: { stakeUsd: number; bankrollUsd?: number; kellyFraction?: number; ytdExtreme?: YtdExtreme },
    nowMs: number,
    signal?: AbortSignal,
  ): Promise<FreshEvaluation> => {
    const refusal = snapshotAssetRefusal(snapshot);
    if (refusal !== null) return { ok: false, reason: refusal };
    const asset = assetFromTicker(snapshot.ticker) as string;
    let reference: PhoenixReference;
    try {
      const longVol = snapshot.kind === "barrier-low" || snapshot.kind === "barrier-high";
      const bridgeFromMs = longVol ? params.ytdExtreme?.observedAtMs : undefined;
      reference = await referenceSource(asset, nowMs, {
        openTimeMs: snapshot.openTimeSec * 1000,
        ...(longVol ? { longVol } : {}),
        ...(bridgeFromMs === undefined ? {} : { bridgeFromMs }),
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (err) {
      return {
        ok: false,
        reason: `Phoenix reference unavailable for ${asset}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    // Re-sample the clock: the Phoenix fetch takes time, and freshness and the settlement-window
    // check must use the time the evaluation is actually made.
    return evaluateWithReference(snapshot, reference, params, feeConfig.fee, clock());
  };

  const evaluations = new SizedMap<StoredEvaluation>(budget);
  let disposed = false;
  const sweepEvaluations = (nowMs: number) => {
    for (const [id, e] of evaluations) if (nowMs - e.createdAtMs > EVALUATION_TTL_MS) evaluations.delete(id);
  };
  const getEvaluation = (id: string, nowMs: number = clock()): StoredEvaluation | undefined => {
    const e = evaluations.get(id);
    if (!e) return undefined;
    if (nowMs - e.createdAtMs > EVALUATION_TTL_MS) {
      evaluations.delete(id);
      return undefined;
    }
    return e;
  };

  /**
   * Stores an evaluation under its input hash (newest last, oldest evicted beyond the cap). Refuses (and
   * stores nothing) when the entry is over the per-entry size or the shared budget is full.
   */
  const storeEvaluation = (
    inputHash: string,
    entry: Omit<StoredEvaluation, "inputHash">,
  ): { id: string } | { refused: string } => {
    const evaluationId = randomIds ? randomId("ev_") : `ev_${inputHash.slice(0, 16)}`;
    const stored: StoredEvaluation = { inputHash, ...entry };
    const bytes =
      budget === undefined && maxEntryBytes === Number.POSITIVE_INFINITY ? 0 : estimateRetainedBytes(stored);
    evaluations.delete(evaluationId);
    const refusal = sizeRefusal(bytes, () => sweepEvaluations(entry.createdAtMs));
    if (refusal !== null) return { refused: refusal };
    evaluations.setSized(evaluationId, stored, bytes);
    for (const [id, e] of evaluations) {
      if (evaluations.size <= maxEvaluations && entry.createdAtMs - e.createdAtMs <= EVALUATION_TTL_MS) break;
      evaluations.delete(id);
    }
    return { id: evaluationId };
  };

  /**
   * Sports game market (spec 016): the World event names both teams; Edge Desk matches the game on
   * Polymarket and reads its moneyline books live, then core prices it. Display only: never a ticket.
   */
  const evaluateSports = async (
    snapshot: WorldMarketSnapshot,
    market: unknown,
    event: unknown,
    params: { stakeUsd: number; bankrollUsd?: number; kellyFraction?: number; ytdExtreme?: YtdExtreme },
  ): Promise<EvaluateWorldResult> => {
    if (params.ytdExtreme !== undefined)
      return { ok: false, reason: "ytdExtreme is only for barrier markets" };
    if (event === undefined) {
      return {
        ok: false,
        reason:
          "sports markets need event: the raw World event (world_get_events) this market belongs to, so both teams are known",
      };
    }
    const g = parseWorldGameEvent(event);
    if (!g.ok) return { ok: false, reason: g.reason };
    const game = g.game;
    if (game.eventTicker !== snapshot.eventTicker)
      return { ok: false, reason: "event is for a different World event" };
    const own = game.markets.find((m) => m.ticker === snapshot.ticker);
    if (!own) return { ok: false, reason: "market is not one of the event's markets" };
    if (own.closeTimeSec !== snapshot.closeTimeSec) {
      return { ok: false, reason: "market close time disagrees between market and event" };
    }
    // The de-vig needs every outcome of the game live and closing together.
    if (game.status !== "active")
      return { ok: false, reason: `World event status is "${game.status}", not active` };
    const inactive = game.markets.find((m) => m.status !== "active");
    if (inactive)
      return { ok: false, reason: `World market ${inactive.ticker} is "${inactive.status}", not active` };
    if (game.markets.some((m) => m.closeTimeSec !== own.closeTimeSec)) {
      return { ok: false, reason: "the event's markets disagree on close time" };
    }
    if (snapshot.title.trim() !== "" && snapshot.title.trim() !== own.title) {
      return { ok: false, reason: "market title disagrees between market and event" };
    }
    let ref: SportsReference | { noReference: string };
    if (!polymarketEnabled) {
      // Data terms switch (spec 029 FR-011): no Polymarket request at all.
      ref = { noReference: POLYMARKET_DISABLED };
    } else {
      try {
        const r = await sportsReference(game);
        ref = r.ok ? r.reference : { noReference: r.reason };
      } catch (err) {
        ref = { noReference: `Polymarket unavailable: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
    // Re-sample the clock after the Polymarket reads, as for Phoenix.
    const evalNowMs = clock();
    if (
      "quotes" in ref &&
      ref.quotes.some((q) => Math.max(q.fetchedAtMs, q.bookTsMs ?? 0) > evalNowMs + CLOCK_SKEW_MS)
    ) {
      return { ok: false, reason: "Polymarket data is timestamped in the future" };
    }
    const rules = worldSportsRules(market);
    const evaluation = evaluateWorldSportsMarket({ ...snapshot, title: own.title, rules }, ref, {
      ...params,
      ...(feeConfig.fee === undefined ? {} : { protocolFeePerContract: feeConfig.fee }),
      nowMs: evalNowMs,
    });
    const inputHash = createHash("sha256")
      .update(canonicalJson({ snapshot, rules, game, reference: ref, params, protocolFee: feeConfig.fee }))
      .digest("hex");
    const storedId = storeEvaluation(inputHash, {
      evaluation,
      snapshot,
      createdAtMs: evalNowMs,
      referenceReadAtMs: "quotes" in ref ? Math.min(...ref.quotes.map((q) => q.fetchedAtMs)) : evalNowMs,
      sports: true,
    });
    if ("refused" in storedId) return { ok: false, reason: storedId.refused };
    const evaluationId = storedId.id;
    return {
      ok: true,
      evaluationId,
      inputHash,
      evaluation,
      snapshotSource: snapshot.source,
      notes: [
        polymarketEnabled
          ? "World data was passed by the agent and is not verified by Edge Desk; Polymarket was read live (public API, nothing stored)."
          : `World data was passed by the agent and is not verified by Edge Desk; ${POLYMARKET_DISABLED}.`,
        "Polymarket is another prediction market, not a sharp bookmaker: agreement is evidence, not proof.",
        `${SPORTS_NO_TICKET}.`,
        "Nothing is signed or traded by this evaluation.",
        ...feeConfig.notes,
      ],
    };
  };

  /** The scan; refuses fixture data when the server serves live ideas only (hosted). */
  const scan = async () => {
    const env = await source();
    if (options.liveIdeasOnly && env.dataMode === "fixture") throw new Error(FIXTURE_NOT_SERVED);
    return env;
  };

  const find = async (id: string) => {
    const env = await scan();
    const idea = env.ideas.find((i) => i.id === id);
    if (!idea) throw new Error(`no idea with id "${id}" in the current scan`);
    return { env, idea };
  };

  return {
    getEvaluation,

    sweep(nowMs = clock()) {
      sweepEvaluations(nowMs);
      pruneTickets(nowMs);
    },

    dispose() {
      disposed = true;
      evaluations.clear();
      tickets.clear();
      usedEvaluations.clear();
    },

    retainedBytes: () => evaluations.bytes + tickets.bytes,

    async evaluateWorldMarket(
      { market, orderbook, read_at, stakeUsd, bankrollUsd, kellyFraction, ytdExtreme, event },
      call,
    ) {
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
      const ytd = parseYtdExtreme(ytdExtreme);
      if (!ytd.ok) return { ok: false, reason: ytd.reason };
      const parsed = parseWorldMcpSnapshot({ market, orderbook, read_at }, { nowMs });
      if (!parsed.ok) return { ok: false, reason: parsed.reason };
      const snapshot = parsed.snapshot;
      const params = {
        stakeUsd,
        ...(bankrollUsd === undefined ? {} : { bankrollUsd }),
        ...(kellyFraction === undefined ? {} : { kellyFraction }),
        ...(ytd.value === undefined ? {} : { ytdExtreme: ytd.value }),
      };
      if (isWorldSportsTicker(snapshot.ticker) || isWorldSportsTicker(snapshot.eventTicker)) {
        return evaluateSports(snapshot, market, event, params);
      }
      const fresh = await evaluateSnapshot(snapshot, params, nowMs, call?.signal);
      if (!fresh.ok) return fresh;
      const { evaluation, reference, evalNowMs } = fresh;

      const inputHash = createHash("sha256")
        .update(canonicalJson({ snapshot, reference, params, protocolFee: feeConfig.fee }))
        .digest("hex");
      // Re-insert so the entry is the newest; evict the oldest beyond the cap.
      const storedId = storeEvaluation(inputHash, {
        evaluation,
        snapshot,
        createdAtMs: evalNowMs,
        referenceReadAtMs: reference.readAtMs,
        ...(ytd.value === undefined ? {} : { ytdExtreme: ytd.value }),
        ...(reference.bridge === undefined ? {} : { bridge: reference.bridge }),
      });
      if ("refused" in storedId) return { ok: false, reason: storedId.refused };
      const evaluationId = storedId.id;
      return {
        ok: true,
        evaluationId,
        inputHash,
        evaluation,
        snapshotSource: snapshot.source,
        notes: [
          "World data was passed by the agent and is not verified by Edge Desk; Phoenix was read live.",
          "Nothing is signed or traded by this evaluation.",
          ...feeConfig.notes,
        ],
      };
    },

    async suggestWorldQuotes({ market, orderbook, read_at, inventory, params }) {
      const nowMs = clock();
      if (!Number.isFinite(inventory) || Math.abs(inventory) > 1e6) {
        return {
          ok: false,
          reason: "inventory must be a finite number of YES contracts (|inventory| <= 1e6)",
        };
      }
      const parsed = parseWorldMcpSnapshot({ market, orderbook, read_at }, { nowMs });
      if (!parsed.ok) return { ok: false, reason: parsed.reason };
      const snapshot = parsed.snapshot;
      // Quotes are an Up/Down model (TWAP window, time to close): refuse other market types before any fetch.
      if (snapshot.kind !== "updown") {
        return {
          ok: false,
          reason: `no quotes: suggest_world_quotes supports hourly Up/Down markets only (got ${snapshot.kind})`,
        };
      }
      // Same path as evaluate_world_market; the stake only sizes a ticket and does not change fair.
      const fresh = await evaluateSnapshot(snapshot, { stakeUsd: 10 }, nowMs);
      if (!fresh.ok) return fresh;
      const { evaluation, reference, evalNowMs } = fresh;
      if (evaluation.fair === null || evaluation.verdict === "stale") {
        return { ok: false, reason: `no quotes: ${evaluation.verdict}: ${evaluation.reasons.join("; ")}` };
      }
      // Same rule as the stake: without a Phoenix open-minute check or a verified subtitle, the open price
      // (the strike) is unverified and no quotes are suggested.
      if (reference.openRefUsd === undefined && snapshot.openPriceVerified !== true) {
        return {
          ok: false,
          reason:
            "no quotes: open price unverified (no Phoenix candle at the open minute and the subtitle did not match)",
        };
      }
      // Quotes are an Up/Down model (TWAP window, time to close); barrier and sports fairs are not quoted.
      if (evaluation.fair.method !== "updown-lognormal-twap") {
        return { ok: false, reason: "no quotes: suggest_world_quotes supports hourly Up/Down markets only" };
      }
      // Core evaluate already priced fair on Phoenix spot minus the open-minute basis (spec 013/015);
      // use it as is so quotes and evaluations can never disagree.
      const fi = evaluation.fair.inputs;
      const basisUsd = evaluation.fair.basis?.usd ?? null;
      const fairYesValue = evaluation.fair.yes;
      let quotes: SuggestedQuotes;
      try {
        quotes = suggestQuotes({
          fair: fairYesValue,
          sigmaAnnual: fi.sigmaAnnual,
          tauSec: fi.tauSec,
          twapWindowSec: fi.twapSec,
          inventory,
          params: Object.fromEntries(
            Object.entries(params ?? {}).filter(([, v]) => v !== undefined),
          ) as Partial<QuoteParams>,
        });
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
      const y = snapshot.book.yes;
      const n = snapshot.book.no;
      const bookTs = [y?.tsSec, n?.tsSec].filter((t): t is number => typeof t === "number");
      const c = (p: number | null | undefined) =>
        p === null || p === undefined ? "-" : (p * 100).toFixed(0);
      const notes = [
        "Advisory only: Edge Desk places no quotes or orders. World offers no public way to post resting quotes; real quoting needs LP access arranged with World.",
        "World data was passed by the agent and is not verified by Edge Desk; Phoenix was read live.",
        basisUsd === null
          ? "Open-minute Phoenix-to-Chainlink basis unavailable (open minute outside the candle window): fair is not basis-adjusted."
          : `Fair adjusted by the open-minute basis: Phoenix minus World open = ${basisUsd.toFixed(2)} USD.`,
        "Half-spread = floor + k x phi(PhiInv(fair)) x sqrt(min(dt, T_eff)/T_eff) (1-sigma move of fair over the quote interval); skewed against inventory; no quotes inside the TWAP window.",
        "World fees for a liquidity provider are unknown; capital and worst case exclude fees.",
        ...evaluation.reasons.map((r) => `Evaluation: ${r}`),
      ];
      return {
        ok: true,
        ticker: snapshot.ticker,
        comparison: `World ${c(y?.bid)}/${c(y?.ask)}, Edge Desk ${c(quotes.yesBid)}/${c(quotes.yesAsk)} (YES bid/ask, cents)`,
        fair: {
          yes: fairYesValue,
          method: "updown-lognormal-twap",
          basisUsd,
          inputs: fi,
          source: reference.source,
          readAt: new Date(reference.readAtMs).toISOString(),
        },
        quotes,
        world: {
          yesBid: y?.bid ?? null,
          yesAsk: y?.ask ?? null,
          noBid: n?.bid ?? null,
          noAsk: n?.ask ?? null,
          source: snapshot.source,
          bookAt: bookTs.length ? new Date(Math.min(...bookTs) * 1000).toISOString() : null,
          readAt: new Date(snapshot.readAtMs).toISOString(),
        },
        notes: [...notes, `Evaluated at ${new Date(evalNowMs).toISOString()}.`],
      };
    },

    async prepareWorldOrder({ evaluationId }) {
      const refuse = (reason: string): PrepareWorldOrderResult => ({ status: "refused", reason });
      const nowMs = clock();
      const stored = getEvaluation(evaluationId, nowMs);
      if (!stored) {
        return refuse(
          "unknown or expired evaluation: run evaluate_world_market again (evaluations last 5 minutes)",
        );
      }
      if (stored.sports) return refuse(SPORTS_NO_TICKET);
      pruneTickets(nowMs);
      // One ticket per evaluation: a live one is returned as is; after it, a new evaluation is needed.
      const used = usedEvaluations.get(evaluationId);
      if (used) {
        const existing = tickets.get(used.ticketId);
        if (existing && existing.recorded === "no" && nowMs < existing.ticket.expiresAtMs) {
          return preparedResult(existing, [
            "Same ticket as before for this evaluation (one per evaluation).",
          ]);
        }
        return refuse(
          "evaluation already used: its ticket expired or was recorded; run evaluate_world_market again with a fresh World read",
        );
      }
      const { evaluation: ev, snapshot } = stored;
      // The evaluation lives 5 minutes, but its World data only as long as evaluate's freshness limit.
      const staleReason = worldDataStaleReason(snapshot, nowMs);
      if (staleReason !== null) {
        return refuse(`evaluation is stale: evaluate again (${staleReason})`);
      }
      const phoenixAgeMs = nowMs - stored.referenceReadAtMs;
      if (!(phoenixAgeMs <= FRESHNESS_LIMITS_MS.phoenix)) {
        return refuse(
          `evaluation is stale: evaluate again (Phoenix reference ${phoenixAgeMs} ms old, limit ${FRESHNESS_LIMITS_MS.phoenix} ms)`,
        );
      }
      if (ev.verdict !== "edge-yes" && ev.verdict !== "edge-no") {
        return refuse(`verdict is ${ev.verdict}, not an edge: ${ev.reasons.join("; ")}`);
      }
      const side = ev.verdict === "edge-yes" ? "yes" : "no";
      const sideEval = ev.sides[side];
      if (!sideEval) return refuse(`no ${side.toUpperCase()} side in the evaluation`);
      if (!(ev.suggestedStakeUsd > 0)) {
        return refuse(`no stake suggested (stake withheld): ${ev.reasons.join("; ")}`);
      }
      if (ev.stakeWithheld !== undefined && ev.stakeWithheld.length > 0) {
        return refuse(`stake withheld: ${ev.stakeWithheld.join("; ")}`);
      }
      const barrierKind = snapshot.kind === "barrier-low" || snapshot.kind === "barrier-high";
      // Fail closed: a barrier ticket must carry the YTD extreme and a complete bridge for its re-check.
      if (barrierKind && (stored.ytdExtreme === undefined || stored.bridge?.complete !== true)) {
        return refuse(
          "barrier evaluation is missing its YTD extreme or a complete Phoenix bridge: evaluate again",
        );
      }
      const { limits, notes } = worldOrderLimitsFromEnv(env);
      let ticket: WorldOrderTicket;
      try {
        ticket = buildWorldOrderTicket(
          {
            evaluationId,
            inputHash: stored.inputHash,
            ticker: snapshot.ticker,
            title: snapshot.title,
            side,
            mint: side === "yes" ? snapshot.yesMint : snapshot.noMint,
            yesMint: snapshot.yesMint,
            noMint: snapshot.noMint,
            stakeUsd: ev.suggestedStakeUsd,
            avgPrice: sideEval.price,
            netEdgePerContract: sideEval.netEdgePerContract,
            // Fractional markets buy stake / price contracts; only whole-contract markets round down
            // (the evaluation already sized those stakes to whole contracts).
            contracts: snapshot.fractionalTrading
              ? ev.suggestedStakeUsd / sideEval.price
              : Math.floor((ev.suggestedStakeUsd + 1e-9) / sideEval.price),
          },
          limits,
          nowMs,
        );
      } catch (err) {
        if (err instanceof WorldOrderError) return refuse(`${err.reason}: ${err.message}`);
        throw err;
      }
      // Hosted: the ticket ID is random too, so only the caller who prepared it can check it.
      if (randomIds) ticket = { ...ticket, id: randomId("wt_") };
      // Same id = same body: keep the existing entry so its recorded state is never reset.
      let entry = tickets.get(ticket.id);
      if (!entry) {
        if (!makeRoomForTicket(nowMs)) {
          return refuse("too many open tickets: wait for some to expire, then prepare again");
        }
        entry = {
          ticket,
          yesMint: snapshot.yesMint,
          noMint: snapshot.noMint,
          recorded: "no",
          ...(stored.ytdExtreme === undefined ? {} : { ytdExtreme: stored.ytdExtreme }),
          pricingMethod: pricingMethod(ev),
        };
        const bytes =
          budget === undefined && maxEntryBytes === Number.POSITIVE_INFINITY
            ? 0
            : estimateRetainedBytes(entry);
        const refusal = sizeRefusal(bytes, () => pruneTickets(nowMs));
        if (refusal !== null) return refuse(refusal);
        tickets.setSized(ticket.id, entry, bytes);
      }
      usedEvaluations.set(evaluationId, { ticketId: ticket.id, usedAtMs: nowMs });
      return preparedResult(entry, notes);
    },

    async checkWorldOrder({ ticketId, market, orderbook, read_at }, call) {
      const refuse = (reason: string): CheckWorldOrderResult => ({ status: "refused", reason });
      const nowMs = clock();
      const entry = tickets.get(ticketId);
      if (!entry) return refuse("unknown ticket: prepare_world_order again");
      const recordedReason =
        "this ticket's fill is already recorded (or being recorded): do not submit it again";
      if (entry.recorded !== "no") return refuse(recordedReason);
      const { ticket } = entry;
      if (!(nowMs < ticket.expiresAtMs)) return refuse("expired: ticket is past its expiry");
      const parsed = parseWorldMcpSnapshot({ market, orderbook, read_at }, { nowMs });
      if (!parsed.ok) return refuse(parsed.reason);
      const snapshot = parsed.snapshot;
      if (snapshot.ticker !== ticket.ticker) return refuse("wrong market: ticker differs from the ticket");
      if (snapshot.yesMint !== entry.yesMint || snapshot.noMint !== entry.noMint) {
        return refuse("wrong mint: market mints differ from the ticket");
      }
      if (ticket.mint !== (ticket.side === "yes" ? snapshot.yesMint : snapshot.noMint)) {
        return refuse("wrong mint: ticket mint is not this side's mint");
      }
      const stakeUsd = Number(ticket.sizeAtomicUsdc) / 1e6;
      const barrierKind = snapshot.kind === "barrier-low" || snapshot.kind === "barrier-high";
      if (barrierKind && entry.ytdExtreme === undefined) {
        return refuse("barrier ticket has no YTD extreme to re-check against: evaluate again");
      }
      // Barrier re-check re-runs the Phoenix bridge from the same YTD reading up to now.
      const fresh = await evaluateSnapshot(
        snapshot,
        { stakeUsd, ...(barrierKind && entry.ytdExtreme ? { ytdExtreme: entry.ytdExtreme } : {}) },
        nowMs,
        call?.signal,
      );
      // A record_world_fill may have run during the Phoenix fetch.
      if (entry.recorded !== "no") return refuse(recordedReason);
      if (!fresh.ok) return refuse(fresh.reason);
      const ev = fresh.evaluation;
      if (ev.fair === null) return refuse(`no fresh fair value (${ev.verdict}): ${ev.reasons.join("; ")}`);
      const method = pricingMethod(ev);
      if (method !== entry.pricingMethod) {
        return refuse(
          `pricing method changed: prepared with "${entry.pricingMethod}", re-check is "${method}"`,
        );
      }
      if (ev.verdict === "stale") return refuse(`stale: ${ev.reasons.join("; ")}`);
      if (ev.verdict === "not-actionable" || ev.verdict === "unsupported") {
        return refuse(`${ev.verdict}: ${ev.reasons.join("; ")}`);
      }
      if (ev.stakeWithheld !== undefined && ev.stakeWithheld.length > 0) {
        return refuse(`stake withheld: ${ev.stakeWithheld.join("; ")}`);
      }
      const sideEval = ev.sides[ticket.side];
      // Fail closed: no fee figure for the side means no check, never "fees = 0".
      if (!sideEval || !Number.isFinite(sideEval.fees.total)) {
        return refuse(`fees unknown: no fresh fee figure for the ${ticket.side.toUpperCase()} side`);
      }
      if (sideEval.fees.unverified.length > 0) {
        return refuse(`fees unverified: ${sideEval.fees.unverified.join(", ")}`);
      }
      const r = coreCheckWorldOrder(
        ticket,
        {
          book: snapshot.book,
          readAtMs: snapshot.readAtMs,
          fairSide: ev.fair[ticket.side],
          feesPerContract: sideEval.fees.total,
          fractionalTrading: snapshot.fractionalTrading,
        },
        fresh.evalNowMs,
      );
      if (!r.ok) return refuse(r.reason);
      return {
        status: "valid",
        ticketId,
        avgPrice: r.avgPrice,
        contracts: r.contracts,
        netEdgePerContract: r.netEdgePerContract,
        payboxTool: "world_buy_outcome",
        payboxArgs: worldBuyOutcomeArgs(ticket),
        expiresAt: new Date(ticket.expiresAtMs).toISOString(),
        approveBy: new Date(ticket.expiresAtMs).toISOString(),
        warning: WORLD_PAYBOX_PRICE_WARNING,
        instruction: WORLD_CHECK_INSTRUCTION,
      };
    },

    async worldBookExposure(
      { wallet, positionsReadAt, positions, rawPositions, ytdExtremes, phoenixAuthority, maxSlippageBps },
      call,
    ) {
      const nowMs = clock();
      const parsed = parseWorldPositions(
        { wallet, positionsReadAt, positions, ...(rawPositions === undefined ? {} : { rawPositions }) },
        { nowMs },
      );
      if (!parsed.ok) return { ok: false, reason: parsed.reason };
      const book = parsed.book;
      const limits = ticketLimits();
      const slip = maxSlippageBps ?? Math.min(DEFAULT_MAX_SLIPPAGE_BPS, limits.maxSlippageBps);
      if (!Number.isInteger(slip) || slip < 1 || slip > limits.maxSlippageBps) {
        return { ok: false, reason: `maxSlippageBps must be an integer from 1 to ${limits.maxSlippageBps}` };
      }
      if (phoenixAuthority !== undefined && !isSolanaAddress(phoenixAuthority)) {
        return { ok: false, reason: "phoenixAuthority must be a Solana public key (base58, 32 bytes)" };
      }
      const ytdByTicker = new Map<string, YtdExtreme>();
      for (const [ticker, y] of Object.entries(ytdExtremes ?? {}).slice(0, 50)) {
        const r = parseYtdExtreme(y);
        if (!r.ok) return { ok: false, reason: `ytdExtremes.${ticker.slice(0, 64)}: ${r.reason}` };
        if (r.value !== undefined) ytdByTicker.set(ticker, r.value);
      }
      const pinned = pinnedPhoenixMarket("BTC");
      if (pinned === null) return { ok: false, reason: "no pinned Phoenix BTC market" };
      const lotSize = 1 / 10 ** pinned.baseLotsDecimals;

      // Phase 1: every network read (Phoenix refs and bridges), one per asset + vol window (+ open minute /
      // bridge start). Plain data out; no validation that depends on the time.
      const refCache = new Map<string, Promise<WorldBookRef>>();
      const items: WorldBookItem[] = [];
      for (const p of book.positions) {
        const snap = p.snapshot;
        const asset = assetFromTicker(snap.ticker);
        if (asset !== "BTC") {
          items.push({
            position: p,
            pre: {
              kind: "no-exposure",
              reason: asset === null ? "not a crypto market" : `${asset} market, not BTC`,
            },
          });
          continue;
        }
        if (snap.kind === "unsupported") {
          items.push({
            position: p,
            pre: {
              kind: "no-exposure",
              reason: `unsupported market: ${snap.unsupportedReason ?? "unknown"}`,
            },
          });
          continue;
        }
        const refusal = snapshotAssetRefusal(snap);
        if (refusal !== null) {
          items.push({ position: p, pre: { kind: "unpriced", reason: refusal } });
          continue;
        }
        const longVol = snap.kind === "barrier-low" || snap.kind === "barrier-high";
        const ytd = longVol ? ytdByTicker.get(snap.ticker) : undefined;
        const opts = {
          openTimeMs: snap.openTimeSec * 1000,
          ...(longVol ? { longVol } : {}),
          ...(ytd === undefined ? {} : { bridgeFromMs: ytd.observedAtMs }),
          ...(call?.signal === undefined ? {} : { signal: call.signal }),
        };
        const key = longVol ? `BTC|long|${ytd?.observedAtMs ?? ""}` : `BTC|short|${opts.openTimeMs}`;
        let pending = refCache.get(key);
        if (pending === undefined) {
          pending = referenceSource("BTC", clock(), opts).then(
            (ref): WorldBookRef => ({ ok: true, ref }),
            (err: unknown): WorldBookRef => ({
              ok: false,
              reason: `Phoenix reference unavailable for BTC: ${err instanceof Error ? err.message : String(err)}`,
            }),
          );
          refCache.set(key, pending);
        }
        items.push({
          position: p,
          pre: { kind: "ref", ref: await pending, ...(ytd === undefined ? {} : { ytd }) },
        });
      }

      // Phase 2: one clock sample after the last read; everything from here is synchronous.
      return assembleWorldBook(
        {
          book,
          items,
          limits,
          slip,
          lotSize,
          ...(phoenixAuthority === undefined ? {} : { phoenixAuthority }),
          ...(feeConfig.fee === undefined ? {} : { protocolFeePerContract: feeConfig.fee }),
        },
        clock(),
      );
    },

    async recordWorldFill({ ticketId, payboxRequestId, txSignature, filledContracts, avgPrice }) {
      const refuse = (reason: string): RecordWorldFillResult => ({ status: "refused", reason });
      const nowMs = clock();
      pruneTickets(nowMs);
      const entry = tickets.get(ticketId);
      if (!entry) return refuse("unknown ticket (or retained window passed)");
      if (entry.recorded !== "no") return refuse("this ticket's fill is already recorded");
      if (payboxRequestId === undefined && txSignature === undefined) {
        return refuse("pass the PayBox request id or the transaction signature");
      }
      if (payboxRequestId !== undefined && !PAYBOX_REQUEST_ID.test(payboxRequestId)) {
        return refuse("payboxRequestId must be 1-128 characters A-Z, a-z, 0-9, _ or -");
      }
      if (txSignature !== undefined && !isSignature(txSignature)) {
        return refuse("txSignature must be a base58 64-byte Solana signature");
      }
      if (!(Number.isFinite(filledContracts) && filledContracts > 0 && filledContracts <= 1e9)) {
        return refuse("filledContracts must be a positive number");
      }
      if (!(Number.isFinite(avgPrice) && avgPrice > 0 && avgPrice <= 1)) {
        return refuse("avgPrice must be in (0, 1]");
      }
      const { ticket } = entry;
      // The fill cannot cost more than the ticket's size (plus one cent for rounding).
      const ticketUsd = Number(ticket.sizeAtomicUsdc) / 1e6;
      if (filledContracts * avgPrice > ticketUsd + 0.01) {
        return refuse(
          `fill cost ${(filledContracts * avgPrice).toFixed(6)} USDC is above the ticket size ${ticketUsd.toFixed(6)} USDC`,
        );
      }
      const flags: WorldFillFlag[] = [];
      if (nowMs > ticket.expiresAtMs) flags.push("approved-after-expiry");
      if (avgPrice > ticket.maxAvgPrice) flags.push("above-max-avg-price");
      const event: WorldFillEvent = {
        v: 1,
        type: "world-fill",
        ts: new Date(nowMs).toISOString(),
        source: "world",
        ticketId: ticket.id,
        evaluationId: ticket.evaluationId,
        marketTicker: ticket.ticker,
        side: ticket.side,
        mint: ticket.mint,
        sizeAtomicUsdc: ticket.sizeAtomicUsdc,
        filledContracts,
        avgPrice,
        flags,
        ...(payboxRequestId === undefined ? {} : { payboxRequestId }),
        ...(txSignature === undefined ? {} : { txSignature }),
      };
      const valid = validateLedgerEvent(event);
      if (typeof valid === "string") return refuse(`invalid ledger event: ${valid}`);
      const path = ledgerPaths().paper;
      // Hold the ticket synchronously, before the first await, so a concurrent call is refused.
      entry.recorded = "pending";
      const keys = [
        ...(payboxRequestId === undefined ? [] : [`rid:${payboxRequestId}`]),
        ...(txSignature === undefined ? [] : [`sig:${txSignature}`]),
      ];
      let seen: Set<string>;
      try {
        seen = await loadFillIds(path);
      } catch (err) {
        entry.recorded = "no";
        return refuse(
          `cannot read the ledger ${displayPath(path)} to check for duplicates (${fsErrorCode(err)})`,
        );
      }
      // Check and reserve with no await in between, so two calls cannot both pass.
      if (keys.some((k) => seen.has(k))) {
        entry.recorded = "no";
        return refuse("this PayBox request id or transaction signature is already recorded");
      }
      for (const k of keys) seen.add(k);
      let appended = false;
      let duplicate = false;
      try {
        const writer = await openLedgerWriter(path);
        try {
          // Under the ledger's exclusive lock: another process may have recorded these ids since the
          // cache was loaded, so re-read the persisted ids before appending.
          const persisted = worldFillIds(await readLedgerText(path));
          if (keys.some((k) => persisted.has(k))) {
            duplicate = true;
            for (const k of keys) if (!persisted.has(k)) seen.delete(k);
            for (const k of persisted) seen.add(k);
          } else {
            await writer.append(event);
            appended = true;
          }
        } finally {
          await writer.close();
        }
      } catch (err) {
        // Roll back only if the line was not written; a failed close after the append keeps the mark.
        if (!appended) {
          entry.recorded = "no";
          for (const k of keys) seen.delete(k);
          // fs errors carry absolute paths in their message; surface only the display path and code.
          throw new Error(`cannot write the ledger ${displayPath(path)} (${fsErrorCode(err)})`);
        }
      }
      if (duplicate) {
        entry.recorded = "no";
        return refuse("this PayBox request id or transaction signature is already recorded");
      }
      entry.recorded = "yes";
      return { status: "recorded", event, ledger: displayPath(path) };
    },

    async listIdeas({ minNetEdge, actionableOnly, limit } = {}) {
      const env = await scan();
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
      // fs errors carry absolute paths in their message; report only the display path and errno code.
      const unreadable = (path: string, err: unknown): LedgerSummaryResult => ({
        available: false,
        reason: `cannot read the ledger ${displayPath(path)} (${fsErrorCode(err)})`,
        command: CALIBRATE_COMMAND,
      });
      let calibration: string;
      try {
        calibration = await readLedgerText(paths.calibration);
      } catch (err) {
        return unreadable(paths.calibration, err);
      }
      if (calibration === "") {
        return {
          available: false,
          reason: `no calibration ledger at ${displayPath(paths.calibration)} (missing or empty); no performance claim without ledger entries`,
          command: CALIBRATE_COMMAND,
        };
      }
      let paper = "";
      if (!options.calibrationOnly) {
        try {
          paper = await readLedgerText(paths.paper);
        } catch (err) {
          return unreadable(paths.paper, err);
        }
      }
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
        ...(options.calibrationOnly ? { paper: HOSTED_NO_PAPER_LEDGER } : {}),
      };
    },
  };
}

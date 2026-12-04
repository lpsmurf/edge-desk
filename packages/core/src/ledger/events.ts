import type { Source } from "../types.js";

/** Schema version written on every ledger line. Readers skip lines with any other version. */
export const LEDGER_VERSION = 1;

interface EventBase {
  v: 1;
  /** ISO-8601 UTC, when the event was produced. */
  ts: string;
  /** Where the event's data came from (constitution II). */
  source: Source;
}

/**
 * One backtest evaluation of an Up/Down window (spec 002 US1).
 * Settlement is the OHLC average of a 1-minute candle, a proxy for World's 60 s TWAP (FR-004).
 */
export interface CalibrationPointEvent extends EventBase {
  type: "calibration-point";
  /**
   * Stable identity `${asset}:${lengthMin}:${windowStartMs}:${evalMs}`, so reruns appended to the same
   * ledger are counted once. Absent on older lines, which are then never de-duplicated.
   */
  id?: string;
  asset: string;
  lengthMin: number;
  /** ISO-8601 */
  windowStart: string;
  /** ISO-8601 */
  windowClose: string;
  /** ISO-8601; the only instant whose data the prediction may use. */
  evaluatedAt: string;
  pYes: number;
  S: number;
  K: number;
  sigma: number;
  tauSec: number;
  outcomeUp: boolean;
}

/** A paper position opened at the World ask (spec 002 US2). Entry time is `ts`. */
export interface EntryOpenedEvent extends EventBase {
  type: "entry-opened";
  ideaId: string;
  marketTicker: string;
  outcome: string;
  /** Entry price per contract (World ask), in [0, 1]. */
  price: number;
  /** All fees per contract, in CASH. */
  feePerContract: number;
  contracts: number;
}

export type ResolvedBy = "live" | "backfill" | "void-timeout";

/** A paper position closed on resolution or voided. Close time is `ts`. */
export interface EntryClosedEvent extends EventBase {
  type: "entry-closed";
  ideaId: string;
  marketTicker: string;
  outcome: string;
  /** 1 or 0 on resolution; 0 when void. */
  payout: number;
  /** Net of fees, in CASH; 0 when void. */
  pnl: number;
  /** Last World mid before close − entry price, in price points; null when unknown. */
  clv: number | null;
  void: boolean;
  /** How the close was found: seen live, from World resolution data after a restart, or 24 h void. */
  resolvedBy: ResolvedBy;
}

/** Phoenix mark vs World (Chainlink) open price at a window open. */
export interface BasisObservationEvent extends EventBase {
  type: "basis-observation";
  asset: string;
  marketTicker: string;
  phoenixMark: number;
  worldOpen: number;
  /** phoenixMark − worldOpen, USD. */
  diff: number;
}

export type WorldFillFlag = "approved-after-expiry" | "above-max-avg-price";

/**
 * A World order the user submitted and approved in PayBox, from an Edge Desk ticket (spec 012 T005).
 * Fill time is `ts`. At least one of payboxRequestId / txSignature is present.
 */
export interface WorldFillEvent extends EventBase {
  type: "world-fill";
  ticketId: string;
  evaluationId: string;
  marketTicker: string;
  side: "yes" | "no";
  /** The outcome mint the ticket named. */
  mint: string;
  /** Ticket size, integer string in atomic USDC. */
  sizeAtomicUsdc: string;
  /** Contracts actually filled (a partial fill is recorded at its size), > 0. */
  filledContracts: number;
  /** Average fill price per contract, in (0, 1]. */
  avgPrice: number;
  flags: WorldFillFlag[];
  payboxRequestId?: string;
  txSignature?: string;
}

/**
 * Result of one `world-calibration` report run (spec 015): model vs World mid vs outcome on recorded
 * World quotes. A backtest, not a live result. `reportJson` is the full WorldCalibrationReport.
 */
export interface WorldCalibrationEvent extends EventBase {
  type: "world-calibration";
  /** "recorded World quotes, N markets, <dates>" */
  label: string;
  markets: number;
  rowsScored: number;
  smallSample: boolean;
  /** Brier on all scored rows. */
  brierModel: number;
  brierWorld: number;
  /** Tickers of the markets behind the numbers, comma-separated. */
  tickers: string;
  /** JSON text of the full report. */
  reportJson: string;
}

/**
 * Result of one `world-mm-sim` run (spec 017): a paper market maker replayed on recorded World quotes.
 * A simulation, not a live result. One event per fill rule and spread setting; `reportJson` is the full
 * report with every simulated fill linked to the recorded row (ticker, ts) that triggered it.
 */
export interface WorldMmSimEvent extends EventBase {
  type: "world-mm-sim";
  /** "simulation, recorded World data, N markets, <dates>" */
  label: string;
  fillRule: "cross" | "volume";
  /** Human label of the fill rule, e.g. "cross only (conservative)". */
  fillRuleLabel: string;
  /** JSON text of the quote parameters (size, limit, k, ...). */
  paramsJson: string;
  markets: number;
  /** ISO times of the first and last recorded row. */
  dataFrom: string;
  dataTo: string;
  /** ISO times the recordings were read (min and max read_at); null when the files do not say. */
  recordedFrom: string | null;
  recordedTo: string | null;
  /** Volume rule: share of the recorded flow we capture (1 = upper bound); null for the cross rule. */
  captureShare: number | null;
  pnlUsd: number;
  /** Sum over fills of contracts × (fair when quoted − fill price), signed for our side. */
  spreadCaptureUsd: number;
  /** pnlUsd − spreadCaptureUsd: inventory moves and settlement. */
  inventoryPnlUsd: number;
  /** Sum of signed YES inventory left at settlement over all markets. */
  endInventorySum: number;
  fills: number;
  contracts: number;
  maxInventory: number;
  /** Sum over fills of contracts × (next-row fair − fill price), signed for our side; < 0 = adverse. */
  markoutUsd: number;
  avgSpreadOurs: number | null;
  avgSpreadWorld: number | null;
  /** Max over markets of the worst settlement loss of the filled position carried. */
  peakSettlementLossUsd: number;
  /** Max over quoted rows of suggestQuotes capitalUsd (inventory at fair + one full fill per side). */
  restingCollateralUsd: number;
  tickers: string;
  reportJson: string;
}

export type LedgerEvent =
  | CalibrationPointEvent
  | EntryOpenedEvent
  | EntryClosedEvent
  | BasisObservationEvent
  | WorldFillEvent
  | WorldCalibrationEvent
  | WorldMmSimEvent;
export type LedgerEventType = LedgerEvent["type"];

export interface SkippedLine {
  /** 1-based line number in the file. */
  line: number;
  reason: string;
}

export interface ParsedLedger {
  events: LedgerEvent[];
  skipped: SkippedLine[];
}

type FieldKind =
  | "string"
  | "iso"
  | "nullable-iso"
  | "number"
  | "nullable-number"
  | "boolean"
  | "string-list"
  | readonly string[];

const SOURCES: readonly Source[] = ["world", "phoenix", "bookmaker", "model"];
const RESOLVED_BY: readonly ResolvedBy[] = ["live", "backfill", "void-timeout"];
const WORLD_FILL_FLAGS: readonly string[] = ["approved-after-expiry", "above-max-avg-price"];
/** PayBox request ids as seen: short opaque tokens. */
const PAYBOX_REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Base58 Solana transaction signature (format only). */
const TX_SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const BASE58_KEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Required fields per event type, beyond v, type, ts and source. */
const SCHEMAS: Record<LedgerEventType, Record<string, FieldKind>> = {
  "calibration-point": {
    asset: "string",
    lengthMin: "number",
    windowStart: "iso",
    windowClose: "iso",
    evaluatedAt: "iso",
    pYes: "number",
    S: "number",
    K: "number",
    sigma: "number",
    tauSec: "number",
    outcomeUp: "boolean",
  },
  "entry-opened": {
    ideaId: "string",
    marketTicker: "string",
    outcome: "string",
    price: "number",
    feePerContract: "number",
    contracts: "number",
  },
  "entry-closed": {
    ideaId: "string",
    marketTicker: "string",
    outcome: "string",
    payout: "number",
    pnl: "number",
    clv: "nullable-number",
    void: "boolean",
    resolvedBy: RESOLVED_BY,
  },
  "basis-observation": {
    asset: "string",
    marketTicker: "string",
    phoenixMark: "number",
    worldOpen: "number",
    diff: "number",
  },
  "world-fill": {
    ticketId: "string",
    evaluationId: "string",
    marketTicker: "string",
    side: ["yes", "no"],
    mint: "string",
    sizeAtomicUsdc: "string",
    filledContracts: "number",
    avgPrice: "number",
    flags: "string-list",
  },
  "world-calibration": {
    label: "string",
    markets: "number",
    rowsScored: "number",
    smallSample: "boolean",
    brierModel: "number",
    brierWorld: "number",
    tickers: "string",
    reportJson: "string",
  },
  "world-mm-sim": {
    label: "string",
    fillRule: ["cross", "volume"],
    fillRuleLabel: "string",
    paramsJson: "string",
    markets: "number",
    dataFrom: "iso",
    dataTo: "iso",
    recordedFrom: "nullable-iso",
    recordedTo: "nullable-iso",
    captureShare: "nullable-number",
    pnlUsd: "number",
    spreadCaptureUsd: "number",
    inventoryPnlUsd: "number",
    endInventorySum: "number",
    fills: "number",
    contracts: "number",
    maxInventory: "number",
    markoutUsd: "number",
    avgSpreadOurs: "nullable-number",
    avgSpreadWorld: "nullable-number",
    peakSettlementLossUsd: "number",
    restingCollateralUsd: "number",
    tickers: "string",
    reportJson: "string",
  },
};

const MAX_REASON = 120;

/** Bounded, non-recursive description of an untrusted value for diagnostics. */
function show(x: unknown): string {
  if (typeof x === "string") return JSON.stringify(x.slice(0, 40)) + (x.length > 40 ? "..." : "");
  if (typeof x === "number" || typeof x === "boolean" || x === null || x === undefined) return String(x);
  return Array.isArray(x) ? "array" : typeof x;
}

const isIso = (x: unknown): boolean => typeof x === "string" && Number.isFinite(Date.parse(x));

function fieldOk(value: unknown, kind: FieldKind): boolean {
  if (typeof kind !== "string") return typeof value === "string" && kind.includes(value);
  switch (kind) {
    case "string":
      return typeof value === "string";
    case "iso":
      return isIso(value);
    case "nullable-iso":
      return value === null || isIso(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "nullable-number":
      return value === null || (typeof value === "number" && Number.isFinite(value));
    case "boolean":
      return typeof value === "boolean";
    case "string-list":
      return Array.isArray(value) && value.every((x) => typeof x === "string");
  }
}

/** Checks beyond field types for a world-fill line; returns a reason or null. */
function worldFillProblem(obj: Record<string, unknown>): string | null {
  const n = obj.filledContracts as number;
  const p = obj.avgPrice as number;
  if (!(n > 0)) return "filledContracts must be > 0";
  if (!(p > 0 && p <= 1)) return "avgPrice must be in (0, 1]";
  if (!/^[0-9]{1,15}$/.test(obj.sizeAtomicUsdc as string)) return "invalid sizeAtomicUsdc";
  if (!BASE58_KEY.test(obj.mint as string)) return "invalid mint";
  if ((obj.flags as string[]).some((f) => !WORLD_FILL_FLAGS.includes(f))) return "unknown flag";
  const rid = obj.payboxRequestId;
  const sig = obj.txSignature;
  if (rid === undefined && sig === undefined) return "needs payboxRequestId or txSignature";
  if (rid !== undefined && !(typeof rid === "string" && PAYBOX_REQUEST_ID.test(rid))) {
    return "invalid payboxRequestId";
  }
  if (sig !== undefined && !(typeof sig === "string" && TX_SIGNATURE.test(sig))) return "invalid txSignature";
  return null;
}

/** The event, or the reason it is not a valid v1 ledger event. Use before appending a line. */
export function validateLedgerEvent(raw: unknown): LedgerEvent | string {
  return validate(raw);
}

/** Returns the event, or the reason it is not a valid v1 ledger event. */
function validate(raw: unknown): LedgerEvent | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "not a JSON object";
  const obj = raw as Record<string, unknown>;
  if (obj.v !== LEDGER_VERSION) return `unsupported version ${show(obj.v)}`;
  const type = obj.type;
  if (typeof type !== "string" || !Object.hasOwn(SCHEMAS, type)) return `unknown type ${show(type)}`;
  if (!isIso(obj.ts)) return "missing or invalid ts";
  if (typeof obj.source !== "string" || !(SOURCES as readonly string[]).includes(obj.source)) {
    return "missing or invalid source";
  }
  const schema = SCHEMAS[type as LedgerEventType];
  for (const [field, kind] of Object.entries(schema)) {
    if (!fieldOk(obj[field], kind)) return `missing or invalid ${field}`;
  }
  if (type === "calibration-point" && obj.id !== undefined && typeof obj.id !== "string") {
    return "missing or invalid id";
  }
  if (type === "world-fill") {
    const problem = worldFillProblem(obj);
    if (problem !== null) return problem;
  }
  return obj as unknown as LedgerEvent;
}

/**
 * Parse a JSON Lines ledger. Never throws on content: blank lines are ignored silently; malformed JSON,
 * unknown types or versions and invalid fields are skipped and reported with their 1-based line number.
 * A malformed final line without a trailing newline is reported as truncated (crash mid-write).
 * Pure: the caller owns the file and must never rewrite it.
 */
export function parseLedger(text: string): ParsedLedger {
  const events: LedgerEvent[] = [];
  const skipped: SkippedLine[] = [];
  const lines = text.split("\n");
  const endsWithNewline = text.endsWith("\n");
  lines.forEach((rawLine, i) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.trim() === "") return;
    const isLast = i === lines.length - 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      const reason = isLast && !endsWithNewline ? "truncated final line" : "malformed JSON";
      skipped.push({ line: i + 1, reason });
      return;
    }
    let result: LedgerEvent | string;
    try {
      result = validate(parsed);
    } catch {
      result = "validation failed";
    }
    if (typeof result === "string") skipped.push({ line: i + 1, reason: result.slice(0, MAX_REASON) });
    else events.push(result);
  });
  return { events, skipped };
}

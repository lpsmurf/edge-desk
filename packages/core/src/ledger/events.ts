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

export type LedgerEvent = CalibrationPointEvent | EntryOpenedEvent | EntryClosedEvent | BasisObservationEvent;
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

type FieldKind = "string" | "iso" | "number" | "nullable-number" | "boolean" | readonly string[];

const SOURCES: readonly Source[] = ["world", "phoenix", "bookmaker", "model"];
const RESOLVED_BY: readonly ResolvedBy[] = ["live", "backfill", "void-timeout"];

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
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "nullable-number":
      return value === null || (typeof value === "number" && Number.isFinite(value));
    case "boolean":
      return typeof value === "boolean";
  }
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

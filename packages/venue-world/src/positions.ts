import { parseWorldMcpSnapshot, type WorldMarketSnapshot } from "./mcp-snapshot.js";

/**
 * Validate the agent-built World positions list for `world_book_exposure` (spec 014 T003). Untrusted input:
 * fails closed with a reason, never throws, never copies unknown fields.
 *
 * The agent joins `world_positions` (mints, sizes) with `world_filter_outcome_mints` ({ markets: [market] })
 * and passes each position as { market, mint, side, contracts, source, readAt }. The filled `world_positions`
 * row shape is not verified (the recorded wallet held none), so a raw `world_positions` payload is only used
 * for its address, as_of and coverage flags; its items are never read.
 */

export interface WorldPosition {
  snapshot: WorldMarketSnapshot;
  side: "yes" | "no";
  mint: string;
  contracts: number;
  source: string;
  readAtMs: number;
}

export interface WorldPositionsCoverage {
  historyAvailable: boolean | null;
  marketDataAvailable: boolean | null;
  tradesTruncated: boolean | null;
  sources: string[];
}

export interface WorldPositionsBook {
  wallet: string;
  readAtMs: number;
  positions: WorldPosition[];
  /** Echo of the raw world_positions payload, when one was passed. */
  raw?: { address: string; asOf: string; coverage: WorldPositionsCoverage };
  notes: string[];
}

export type WorldPositionsParseResult =
  | { ok: true; book: WorldPositionsBook }
  | { ok: false; reason: string };

const MAX_INPUT_CHARS = 2_000_000;
const MAX_POSITIONS = 50;
const MAX_FUTURE_SKEW_MS = 60_000;
/** Max age of positionsReadAt, every row's readAt and world_positions.as_of: a book older than this is refused. */
export const WORLD_POSITIONS_MAX_AGE_MS = 120_000;
const MAX_CONTRACTS = 1e9;
const BASE58_KEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ISO_WITH_ZONE = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Strict ISO 8601 with a zone (nanosecond fractions as World returns them are accepted). */
function isoMs(v: unknown): number {
  return typeof v === "string" && v.length <= 64 && ISO_WITH_ZONE.test(v) ? Date.parse(v) : Number.NaN;
}

function coverage(raw: unknown): { ok: true; value: WorldPositionsCoverage } | { ok: false; reason: string } {
  if (!isObj(raw)) return { ok: false, reason: "world_positions.coverage is missing" };
  const flag = (k: string): boolean | null | "bad" => {
    const v = raw[k];
    return v === undefined ? null : typeof v === "boolean" ? v : "bad";
  };
  const historyAvailable = flag("history_available");
  const marketDataAvailable = flag("market_data_available");
  const tradesTruncated = flag("trades_truncated");
  if (historyAvailable === "bad" || marketDataAvailable === "bad" || tradesTruncated === "bad") {
    return { ok: false, reason: "world_positions.coverage flags must be booleans" };
  }
  if (historyAvailable !== true)
    return { ok: false, reason: "world_positions coverage: history not available" };
  if (marketDataAvailable !== true) {
    return { ok: false, reason: "world_positions coverage: market data not available" };
  }
  if (tradesTruncated !== false) return { ok: false, reason: "world_positions coverage: trades truncated" };
  const sources = Array.isArray(raw.sources)
    ? raw.sources
        .filter((s): s is string => typeof s === "string")
        .map((s) => s.slice(0, 64))
        .slice(0, 10)
    : [];
  return { ok: true, value: { historyAvailable, marketDataAvailable, tradesTruncated, sources } };
}

export interface WorldPositionsInput {
  /** Wallet the positions belong to (shown to the user for confirmation). */
  wallet: unknown;
  /** ISO time world_positions was read. */
  positionsReadAt: unknown;
  positions: unknown;
  /** Optional raw world_positions output: address, as_of and coverage only. */
  rawPositions?: unknown;
}

export function parseWorldPositions(
  input: WorldPositionsInput,
  opts?: { nowMs?: number },
): WorldPositionsParseResult {
  const nowMs = opts?.nowMs ?? Date.now();
  const fail = (reason: string): WorldPositionsParseResult => ({ ok: false, reason });
  let size: number;
  try {
    size = JSON.stringify(input)?.length ?? 0;
  } catch {
    return fail("input is not JSON-serialisable");
  }
  if (size > MAX_INPUT_CHARS) return fail("input too large");
  if (!isObj(input)) return fail("input must be an object");

  const wallet = input.wallet;
  if (typeof wallet !== "string" || !BASE58_KEY.test(wallet)) {
    return fail("wallet must be a Solana address (base58)");
  }
  const readAtMs = isoMs(input.positionsReadAt);
  if (!Number.isFinite(readAtMs)) return fail("positionsReadAt must be ISO 8601 with Z or an offset");
  if (readAtMs > nowMs + MAX_FUTURE_SKEW_MS) return fail("positionsReadAt is in the future");
  const tooOld = (ms: number) => nowMs - ms > WORLD_POSITIONS_MAX_AGE_MS;
  const ageText = (ms: number) =>
    `${Math.round((nowMs - ms) / 1000)} s old, limit ${WORLD_POSITIONS_MAX_AGE_MS / 1000} s: read world_positions again`;
  if (tooOld(readAtMs)) return fail(`positionsReadAt is ${ageText(readAtMs)}`);

  const notes: string[] = [];
  let raw: WorldPositionsBook["raw"];
  if (input.rawPositions !== undefined) {
    const r = input.rawPositions;
    if (!isObj(r)) return fail("rawPositions must be the world_positions object");
    if (r.kind !== undefined && r.kind !== "world_positions")
      return fail("rawPositions is not world_positions output");
    if (typeof r.address !== "string" || r.address.length > 64)
      return fail("world_positions.address is missing");
    if (r.address !== wallet) return fail("mixed wallets: world_positions.address differs from wallet");
    const asOfMs = isoMs(r.as_of);
    if (!Number.isFinite(asOfMs)) return fail("world_positions.as_of is not an ISO 8601 time");
    if (asOfMs > nowMs + MAX_FUTURE_SKEW_MS) return fail("world_positions.as_of is in the future");
    if (tooOld(asOfMs)) return fail(`world_positions.as_of is ${ageText(asOfMs)}`);
    const cov = coverage(r.coverage);
    if (!cov.ok) return fail(cov.reason);
    raw = { address: r.address, asOf: r.as_of as string, coverage: cov.value };
    notes.push("world_positions items are not read: the filled row shape is unverified");
  }

  if (!Array.isArray(input.positions)) return fail("positions must be an array");
  if (input.positions.length > MAX_POSITIONS) return fail(`at most ${MAX_POSITIONS} positions`);
  const seenMints = new Set<string>();
  const positions: WorldPosition[] = [];
  for (const [i, p] of input.positions.entries()) {
    const at = `positions[${i}]`;
    if (!isObj(p)) return fail(`${at} must be an object`);
    if (p.wallet !== undefined && p.wallet !== wallet)
      return fail(`mixed wallets: ${at}.wallet differs from wallet`);
    if (p.side !== "yes" && p.side !== "no") return fail(`${at}.side must be "yes" or "no"`);
    if (typeof p.mint !== "string" || !BASE58_KEY.test(p.mint))
      return fail(`${at}.mint must be a Solana address`);
    if (typeof p.source !== "string" || p.source.trim() === "" || p.source.length > 200) {
      return fail(`${at}.source must be 1-200 characters`);
    }
    const posReadAtMs = isoMs(p.readAt);
    if (!Number.isFinite(posReadAtMs)) return fail(`${at}.readAt must be ISO 8601 with Z or an offset`);
    if (posReadAtMs > nowMs + MAX_FUTURE_SKEW_MS) return fail(`${at}.readAt is in the future`);
    if (tooOld(posReadAtMs)) return fail(`${at}.readAt is ${ageText(posReadAtMs)}`);
    const contracts = p.contracts;
    if (
      typeof contracts !== "number" ||
      !Number.isFinite(contracts) ||
      contracts <= 0 ||
      contracts > MAX_CONTRACTS
    ) {
      return fail(`${at}.contracts must be a positive finite number`);
    }
    if (!isObj(p.market)) return fail(`${at}.market must be a world market object`);
    // The market object as world_get_markets / world_filter_outcome_mints return it; no book is needed here.
    const accounts = isObj(p.market.accounts) ? Object.values(p.market.accounts) : [];
    const acct = accounts.length === 1 && isObj(accounts[0]) ? accounts[0] : {};
    const parsed = parseWorldMcpSnapshot(
      {
        market: p.market,
        orderbook: { yesMint: acct.yesMint, noMint: acct.noMint, yes: null, no: null },
        read_at: p.readAt,
      },
      { nowMs },
    );
    if (!parsed.ok) return fail(`${at}.market: ${parsed.reason}`);
    const snapshot = parsed.snapshot;
    const sideMint = p.side === "yes" ? snapshot.yesMint : snapshot.noMint;
    if (p.mint !== sideMint) {
      return fail(`${at}: mint is not the ${p.side.toUpperCase()} mint of ${snapshot.ticker}`);
    }
    if (!snapshot.fractionalTrading && !Number.isInteger(contracts)) {
      return fail(`${at}.contracts must be whole: ${snapshot.ticker} trades whole contracts only`);
    }
    if (seenMints.has(p.mint)) return fail(`${at}: duplicate mint ${p.mint}`);
    seenMints.add(p.mint);
    positions.push({
      snapshot,
      side: p.side,
      mint: p.mint,
      contracts,
      source: p.source.trim(),
      readAtMs: posReadAtMs,
    });
  }
  return { ok: true, book: { wallet, readAtMs, positions, ...(raw === undefined ? {} : { raw }), notes } };
}

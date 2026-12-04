import { z } from "zod";

/**
 * Parse agent-supplied World MCP output (`world_get_markets` for one market + `world_orderbook`) into a
 * validated snapshot. Input is untrusted: fails closed with a reason, never throws, never copies unknown fields.
 */

export interface WorldBookSide {
  bid: number | null;
  ask: number | null;
  bidQty: number | null;
  askQty: number | null;
  tsSec: number;
  slotId: number;
}

export type WorldMarketKind = "updown" | "barrier-low" | "barrier-high" | "unsupported";

export interface WorldMarketSnapshot {
  ticker: string;
  eventTicker: string;
  title: string;
  status: string;
  marketType: string;
  kind: WorldMarketKind;
  unsupportedReason?: string;
  yesMint: string;
  noMint: string;
  openPriceUsd?: number;
  /** true when metadata.open_price matched the "Price to beat" subtitle to the cent. */
  openPriceVerified?: boolean;
  barrierUsd?: number;
  /** Barrier markets: the rule's touch window, the calendar year in UTC (Unix seconds). */
  barrierWindowStartSec?: number;
  barrierWindowEndSec?: number;
  settlementSource: string | null;
  twapSeconds?: number;
  openTimeSec: number;
  closeTimeSec: number;
  /** market.fractionalTradingEnabled; anything but literal `true` means whole contracts only */
  fractionalTrading: boolean;
  book: { yes: WorldBookSide | null; no: WorldBookSide | null };
  readAtMs: number;
  source: "World MCP (via PayBox), passed by agent";
}

export type WorldMcpParseResult = { ok: true; snapshot: WorldMarketSnapshot } | { ok: false; reason: string };

const MAX_INPUT_CHARS = 200_000;
const MAX_FUTURE_SKEW_MS = 60_000;
const MAX_STR = 200;

const str = z.string().max(2000);
const numLike = z.union([z.number(), z.string().max(64)]);

const tokenSchema = z.object({ value: z.unknown().optional() }).passthrough();
const rulesSchema = z
  .object({ template: str.optional(), tokens: z.record(z.string(), tokenSchema).optional() })
  .passthrough();

const marketSchema = z
  .object({
    ticker: str.min(1),
    eventTicker: str.min(1),
    title: str.optional(),
    status: str.min(1),
    marketType: str.optional(),
    openTime: numLike,
    closeTime: numLike,
    yesSubTitle: str.optional(),
    fractionalTradingEnabled: z.unknown().optional(),
    accounts: z.record(z.string(), z.object({ yesMint: str.min(1), noMint: str.min(1) }).passthrough()),
    metadata: z.record(z.string(), z.unknown()).nullish(),
    rulesPrimary: rulesSchema.nullish(),
    rulesSecondary: rulesSchema.nullish(),
  })
  .passthrough();

const sideSchema = z
  .object({
    ts: numLike,
    slotId: numLike,
    bid: numLike.nullish(),
    ask: numLike.nullish(),
    bidQty: numLike.nullish(),
    askQty: numLike.nullish(),
  })
  .passthrough();

const orderbookSchema = z
  .object({ yesMint: str.min(1), noMint: str.min(1), yes: sideSchema.nullish(), no: sideSchema.nullish() })
  .passthrough();

const inputSchema = z
  .object({ market: z.unknown(), orderbook: z.unknown(), read_at: z.string().max(64) })
  .passthrough();

class Reject extends Error {}
const fail = (reason: string): never => {
  throw new Reject(reason);
};

/** Solana base58 public key: 32–44 chars, no 0/O/I/l. */
const BASE58_KEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** Unix seconds sanity bound (year 2100). Rejects millisecond timestamps passed by mistake. */
const MAX_UNIX_SEC = 4_102_444_800;

/** World's exact Up/Down rule (2026-12-03). Exact match keeps YES = "close ≥ open"; anything else is unsupported. */
const UPDOWN_TEMPLATE =
  "If the {source} price at {closeTime} is at least the {source} price at {openTime}, then the market resolves to Yes.";

/** World's exact Up/Down settlement description (secondary rule, 2026-12-03): a time-weighted average. */
const UPDOWN_SECONDARY_TEMPLATE =
  "This market is settled using the {source} price feed. The open price is the {source} price at market open time, and the close price is the {source} price at market close time. Each price is a time-weighted average: over the {window}-second window ending at that time, the {source} price is continuously averaged, and that average is the value used to settle.";

/**
 * World's exact BTC year barrier rules (WXBTCYR, verified 2026-12-03): YES if Chainlink BTC/USD trades below
 * (or above) the threshold at any point during the year, i.e. continuous touch. Only these exact texts are
 * priced; anything else (daily closes, another asset, another wording) is unsupported.
 */
const BARRIER_PRIMARY =
  /^Resolves YES if the price of Bitcoin \(BTC\/USD\) trades \{threshold\} at any point during (20[0-9]{2}); otherwise resolves NO\.$/;
const BARRIER_SECONDARY =
  /^The Bitcoin price is the BTC\/USD price reported on-chain by Chainlink; the (lowest|highest) price reached at any time during (20[0-9]{2}) determines resolution\.$/;

const trunc = (s: string): string => (s.length > MAX_STR ? s.slice(0, MAX_STR) : s);

/** Plain decimal only: rejects hex, binary, octal, exponents, whitespace and leading dots. */
const DECIMAL = /^-?[0-9]{1,20}(\.[0-9]{1,20})?$/;

function toNum(v: unknown, what: string): number {
  const n = typeof v === "number" ? v : typeof v === "string" && DECIMAL.test(v) ? Number(v) : Number.NaN;
  if (!Number.isFinite(n)) return fail(`${what} is not a finite number`);
  return n === 0 ? 0 : n; // normalise -0
}

function toInt(v: unknown, what: string): number {
  const n = toNum(v, what);
  if (!Number.isInteger(n) || n < 0) return fail(`${what} must be a non-negative integer`);
  return n;
}

/** metadata.open_price (u64, 1e-11 USD) -> USD using exact integer math. */
function openPriceToUsd(v: unknown): number {
  let big: bigint;
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v) || v <= 0)
      return fail("metadata.open_price must be a positive safe integer");
    big = BigInt(v);
  } else if (typeof v === "string" && /^[0-9]{1,30}$/.test(v)) {
    big = BigInt(v);
  } else return fail("metadata.open_price is not a numeric value");
  if (big <= 0n) return fail("metadata.open_price must be positive");
  const scale = 100_000_000_000n;
  const usd = Number(`${big / scale}.${(big % scale).toString().padStart(11, "0")}`);
  if (!Number.isFinite(usd)) return fail("metadata.open_price out of range");
  return usd;
}

function parseSide(raw: z.infer<typeof sideSchema> | null | undefined, label: string): WorldBookSide | null {
  if (!raw) return null;
  const price = (v: unknown, n: string): number | null => {
    if (v === null || v === undefined) return null;
    const p = toNum(v, `${label}.${n}`);
    if (!(p > 0 && p <= 1)) return fail(`${label}.${n} must be in (0, 1]`);
    return p;
  };
  const qty = (v: unknown, n: string): number | null => {
    if (v === null || v === undefined) return null;
    const q = toNum(v, `${label}.${n}`);
    if (q < 0) return fail(`${label}.${n} must be >= 0`);
    return q;
  };
  const side = {
    bid: price(raw.bid, "bid"),
    ask: price(raw.ask, "ask"),
    bidQty: qty(raw.bidQty, "bidQty"),
    askQty: qty(raw.askQty, "askQty"),
    tsSec: boundedTs(raw.ts, `${label}.ts`),
    slotId: toInt(raw.slotId, `${label}.slotId`),
  };
  if (side.bid !== null && side.ask !== null && side.bid > side.ask)
    return fail(`${label} book is crossed (bid > ask)`);
  if ((side.ask === null) !== (side.askQty === null))
    return fail(`${label}.ask and askQty must both be present or both null`);
  if ((side.bid === null) !== (side.bidQty === null))
    return fail(`${label}.bid and bidQty must both be present or both null`);
  return side;
}

function boundedTs(v: unknown, what: string): number {
  const n = toInt(v, what);
  if (n > MAX_UNIX_SEC) return fail(`${what} is not a Unix-seconds timestamp`);
  return n;
}

function tokenString(rules: z.infer<typeof rulesSchema> | null | undefined, name: string): string | null {
  const v = rules?.tokens?.[name]?.value;
  return typeof v === "string" || typeof v === "number" ? String(v) : null;
}

function classify(m: z.infer<typeof marketSchema>): {
  kind: WorldMarketKind;
  unsupportedReason?: string;
  barrierUsd?: number;
  barrierWindowStartSec?: number;
  barrierWindowEndSec?: number;
  openPriceUsd?: number;
  openPriceVerified?: boolean;
} {
  const template = m.rulesPrimary?.template ?? "";
  const open = m.metadata?.open_price;
  if (template.replace(/\s+/g, " ").trim() === UPDOWN_TEMPLATE) {
    if (open === undefined || open === null)
      return { kind: "unsupported", unsupportedReason: "up/down market without metadata.open_price" };
    const openPriceUsd = openPriceToUsd(open);
    const sub = /^Price to beat: \$([0-9,]+(?:\.[0-9]+)?)$/.exec((m.yesSubTitle ?? "").trim());
    if (!sub?.[1]) return { kind: "updown", openPriceUsd, openPriceVerified: false };
    {
      const beat = Number(sub[1].replace(/,/g, ""));
      if (!Number.isFinite(beat) || Math.abs(beat - openPriceUsd) > 0.01) {
        return fail("open price disagrees with 'Price to beat' subtitle");
      }
    }
    return { kind: "updown", openPriceUsd, openPriceVerified: true };
  }
  const primary = BARRIER_PRIMARY.exec(template.replace(/\s+/g, " ").trim());
  if (primary) {
    const secondary = BARRIER_SECONDARY.exec((m.rulesSecondary?.template ?? "").replace(/\s+/g, " ").trim());
    if (!secondary || secondary[2] !== primary[1]) {
      return { kind: "unsupported", unsupportedReason: "barrier settlement description not recognised" };
    }
    const th = tokenString(m.rulesPrimary, "threshold");
    const hit = th ? /^(below|above) \$(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)$/.exec(th.trim()) : null;
    if (!hit?.[1] || !hit[2])
      return { kind: "unsupported", unsupportedReason: "barrier threshold not parseable" };
    // "below" must be settled on the year's lowest price, "above" on the highest.
    if ((hit[1] === "below") !== (secondary[1] === "lowest")) {
      return {
        kind: "unsupported",
        unsupportedReason: "barrier threshold and settlement description disagree",
      };
    }
    const barrierUsd = Number(hit[2].replace(/,/g, ""));
    if (!(Number.isFinite(barrierUsd) && barrierUsd > 0)) {
      return { kind: "unsupported", unsupportedReason: "barrier threshold not parseable" };
    }
    const year = Number(primary[1]);
    const barrierWindowStartSec = Date.UTC(year, 0, 1) / 1000;
    const barrierWindowEndSec = Date.UTC(year + 1, 0, 1) / 1000;
    const closeTimeSec = toInt(m.closeTime, "closeTime");
    if (!(closeTimeSec > barrierWindowStartSec && closeTimeSec <= barrierWindowEndSec)) {
      return { kind: "unsupported", unsupportedReason: `market close time is outside ${year}` };
    }
    return {
      kind: hit[1] === "below" ? "barrier-low" : "barrier-high",
      barrierUsd,
      barrierWindowStartSec,
      barrierWindowEndSec,
    };
  }
  return { kind: "unsupported", unsupportedReason: "rules template not recognised" };
}

function build(input: unknown, nowMs: number): WorldMarketSnapshot {
  const top = inputSchema.safeParse(input);
  if (!top.success) return fail("input must be { market, orderbook, read_at }");
  const mk = marketSchema.safeParse(top.data.market);
  if (!mk.success) return fail(`market invalid: ${mk.error.issues[0]?.path.join(".") || "root"}`);
  const ob = orderbookSchema.safeParse(top.data.orderbook);
  if (!ob.success) return fail(`orderbook invalid: ${ob.error.issues[0]?.path.join(".") || "root"}`);
  const m = mk.data;
  const o = ob.data;

  // Count raw own keys: schema parsing silently drops a `__proto__` key, which would hide a second account.
  const rawAccounts = (top.data.market as { accounts?: unknown }).accounts;
  const rawKeys =
    rawAccounts && typeof rawAccounts === "object" ? Reflect.ownKeys(rawAccounts as object).length : 0;
  if (rawKeys !== 1) return fail(`market must have exactly one account mint pair (found ${rawKeys})`);

  const pairs = new Set(Object.values(m.accounts).map((a) => `${a.yesMint}|${a.noMint}`));
  if (pairs.size !== 1) return fail(`market must have exactly one account mint pair (found ${pairs.size})`);
  const acct = Object.values(m.accounts)[0];
  if (!acct) return fail("market has no accounts");
  if (!BASE58_KEY.test(acct.yesMint) || !BASE58_KEY.test(acct.noMint))
    return fail("market mints are not valid Solana addresses");
  if (acct.yesMint === acct.noMint) return fail("YES and NO mints must differ");
  if (acct.yesMint !== o.yesMint || acct.noMint !== o.noMint)
    return fail("orderbook is for a different market");

  const openTimeSec = toInt(m.openTime, "openTime");
  const closeTimeSec = toInt(m.closeTime, "closeTime");
  if (closeTimeSec <= openTimeSec) return fail("closeTime must be after openTime");
  if (closeTimeSec > MAX_UNIX_SEC) return fail("closeTime is not a Unix-seconds timestamp");

  const readAtMs = Date.parse(top.data.read_at);
  if (!Number.isFinite(readAtMs)) return fail("read_at is not a valid ISO 8601 timestamp");
  if (readAtMs > nowMs + MAX_FUTURE_SKEW_MS) return fail("read_at is in the future");

  const cls = classify(m);
  if (cls.kind === "updown") {
    const ruleOpen = tokenString(m.rulesPrimary, "openTime");
    const ruleClose = tokenString(m.rulesPrimary, "closeTime");
    if (ruleOpen !== String(openTimeSec) || ruleClose !== String(closeTimeSec)) {
      return fail("rule openTime/closeTime disagree with the market's openTime/closeTime");
    }
    const secondary = (m.rulesSecondary?.template ?? "").replace(/\s+/g, " ").trim();
    if (secondary !== UPDOWN_SECONDARY_TEMPLATE) {
      return fail("up/down settlement description is not the supported time-weighted average rule");
    }
    const srcA = tokenString(m.rulesPrimary, "source");
    const srcB = tokenString(m.rulesSecondary, "source");
    if (srcA === null || srcA !== srcB) return fail("primary and secondary rule sources disagree");
    if (tokenString(m.rulesSecondary, "window") === null)
      return fail("up/down rule has no settlement window");
  }
  const twap = tokenString(m.rulesSecondary, "window");
  let twapNum: number | undefined;
  if (twap !== null) {
    if (!/^[0-9]{1,4}$/.test(twap) || Number(twap) < 1 || Number(twap) > 3600) {
      return fail("rules window must be an integer number of seconds in [1, 3600]");
    }
    twapNum = Number(twap);
  }
  const source =
    tokenString(m.rulesPrimary, "source") ??
    tokenString(m.rulesSecondary, "source") ??
    m.rulesSecondary?.template ??
    null;
  // Never truncate the settlement source: a second asset past the cut would hide from the asset check.
  if (source !== null && source.length > MAX_STR) return fail("settlement source is too long");

  const snap: WorldMarketSnapshot = {
    ticker: trunc(m.ticker),
    eventTicker: trunc(m.eventTicker),
    title: trunc(m.title ?? ""),
    status: trunc(m.status),
    marketType: trunc(m.marketType ?? ""),
    kind: cls.kind,
    yesMint: acct.yesMint,
    noMint: acct.noMint,
    settlementSource: source === null ? null : trunc(source),
    openTimeSec,
    closeTimeSec,
    fractionalTrading: m.fractionalTradingEnabled === true,
    book: { yes: parseSide(o.yes, "yes"), no: parseSide(o.no, "no") },
    readAtMs,
    source: "World MCP (via PayBox), passed by agent",
  };
  if (cls.unsupportedReason !== undefined) snap.unsupportedReason = cls.unsupportedReason;
  if (cls.openPriceUsd !== undefined) snap.openPriceUsd = cls.openPriceUsd;
  if (cls.openPriceVerified !== undefined) snap.openPriceVerified = cls.openPriceVerified;
  if (cls.barrierUsd !== undefined) snap.barrierUsd = cls.barrierUsd;
  if (cls.barrierWindowStartSec !== undefined) snap.barrierWindowStartSec = cls.barrierWindowStartSec;
  if (cls.barrierWindowEndSec !== undefined) snap.barrierWindowEndSec = cls.barrierWindowEndSec;
  if (twapNum !== undefined) snap.twapSeconds = twapNum;
  return snap;
}

export function parseWorldMcpSnapshot(input: unknown, opts?: { nowMs?: number }): WorldMcpParseResult {
  try {
    let size: number;
    try {
      size = JSON.stringify(input)?.length ?? 0;
    } catch {
      return { ok: false, reason: "input is not JSON-serialisable" };
    }
    if (size > MAX_INPUT_CHARS) return { ok: false, reason: "input too large" };
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      return { ok: false, reason: "input must be an object" };
    }
    return { ok: true, snapshot: build(input, opts?.nowMs ?? Date.now()) };
  } catch (e) {
    return { ok: false, reason: e instanceof Reject ? e.message : "unexpected parse failure" };
  }
}

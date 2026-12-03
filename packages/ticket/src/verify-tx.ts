import { encodeBase58 } from "./base58.js";

/**
 * Check the exact bytes of a Phoenix order before they go to the wallet (spec 004, SC-003). Run on
 * the server before responding and in the browser right before `signAndSendTransaction`, so a
 * tampered or mis-built transaction never reaches a signing prompt. Pure and SDK-free: it parses
 * the Solana wire format itself.
 *
 * Accepted shape, nothing else:
 * - one signature slot, still empty (all zero), and exactly one required signer;
 * - a v0 message without address lookup tables;
 * - fee payer (first account) = the connected wallet;
 * - instructions exactly [ComputeBudget SetComputeUnitLimit, Phoenix order], so no token or SOL
 *   transfer, no priority-fee instruction and no other program can ride along;
 * - the Phoenix instruction is a PlaceMarketOrder (IOC packet): its discriminator, its fixed
 *   accounts (program, log authority, global config, the wallet as signer) and its trader account,
 *   which must be the wallet's own trader PDA (index 0, subaccount 0), supplied by the caller;
 * - the order packet itself, fully decoded with no short or trailing bytes: side, base lots, price
 *   limit in ticks and the market (orderbook) account must equal the ticket's, the order must fill
 *   in full or not at all, and every other field must be the SDK's default (no expiry slot, no
 *   client id, no flags, no quote-lot cap), so nothing the user did not see can ride in the packet;
 * - the recent blockhash (the transaction's on-chain expiry) equals the ticket's (required).
 * - no writable account except the fee payer and the order's own writable accounts.
 * Flight-routed orders are not accepted here yet (the route builds direct Phoenix orders only).
 */

export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
/** Phoenix perps program on mainnet; pinned to the SDK's value by a test. */
export const PHOENIX_PROGRAM = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
/** Phoenix log authority and global configuration accounts; pinned to the SDK by a test. */
export const PHOENIX_LOG_AUTHORITY = "GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS";
export const PHOENIX_GLOBAL_CONFIG = "2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ";
/**
 * Anchor discriminator of PlaceMarketOrder: sha256("global:place_market_order")[0..8], as in the
 * Rise SDK's DISCRIMINANTS.PLACE_MARKET_ORDER (copied so the browser needs no SDK; a test pins it).
 * The SDK's encoder follows it with the order-packet tag 2 (immediate-or-cancel).
 */
export const PLACE_MARKET_ORDER_DISCRIMINATOR: readonly number[] = [90, 118, 192, 252, 192, 99, 39, 145];
const IOC_PACKET_TAG = 2;
/** PlaceMarketOrder accounts: program, log authority, global config, trader (signer), trader account,
 * perp asset map, ≥1 global-trader-index arena, ≥1 active-trader-buffer arena, orderbook, splines. */
const MIN_ORDER_ACCOUNTS = 10;

export type TxCheckCode =
  | "malformed"
  | "not-v0"
  | "lookup-tables"
  | "signers"
  | "already-signed"
  | "fee-payer"
  | "programs"
  | "compute-budget"
  | "order-instruction"
  | "trader-account"
  | "order-params"
  | "blockhash"
  | "unknown-market"
  | "writable-accounts";

const MESSAGES: Record<TxCheckCode, string> = {
  malformed: "The transaction bytes are malformed.",
  "not-v0": "Only v0 transactions are accepted.",
  "lookup-tables": "The transaction uses address lookup tables.",
  signers: "The transaction needs a signer other than your wallet.",
  "already-signed": "The transaction is already signed.",
  "fee-payer": "The transaction is not paid by the connected wallet.",
  programs: "The transaction calls programs other than Compute Budget and Phoenix.",
  "compute-budget": "The compute-budget instruction is not a plain compute-unit limit.",
  "order-instruction": "The Phoenix instruction is not a plain market order.",
  "trader-account": "The order does not trade from your own Phoenix trader account.",
  "order-params": "The order in the transaction differs from the ticket (market, side, size or price limit).",
  blockhash: "The transaction's blockhash is missing or differs from the ticket's.",
  "unknown-market": "Edge Desk has no pinned Phoenix market for this symbol.",
  "writable-accounts": "The transaction writes to accounts the Phoenix order does not use.",
};

export class TxCheckError extends Error {
  readonly code: TxCheckCode;
  constructor(code: TxCheckCode) {
    super(MESSAGES[code]);
    this.name = "TxCheckError";
    this.code = code;
  }
}

/** What the order packet must say: the ticket the user is looking at. */
export interface ExpectedMarketOrder {
  side: "long" | "short";
  /** Exact size in base lots (decimal integer string or bigint). */
  baseLots: string | bigint;
  /** Exact price limit in ticks (decimal integer string or bigint). */
  priceInTicks: string | bigint;
  /** Phoenix market (orderbook) account; the second-to-last account of the instruction. */
  marketAccount: string;
}

export interface OrderTxExpectation {
  /** The connected wallet; must be the only signer and the fee payer. */
  feePayer: string;
  /** The wallet's trader PDA (index 0, subaccount 0), derived by the caller from `feePayer`. */
  traderAccount: string;
  /** Phoenix program id; defaults to {@link PHOENIX_PROGRAM}. */
  phoenixProgramId?: string;
  /** The order the packet must encode. */
  order: ExpectedMarketOrder;
  /** The ticket's blockhash; required, and the transaction's must equal it. */
  recentBlockhash: string;
}

export interface VerifiedOrderTx {
  feePayer: string;
  recentBlockhash: string;
  programIds: string[];
  /** Accounts the transaction may write, fee payer first. */
  writable: string[];
}

function base64ToBytes(b64: string): Uint8Array {
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    throw new TxCheckError("malformed");
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

class Reader {
  private o = 0;
  constructor(private readonly b: Uint8Array) {}
  get offset() {
    return this.o;
  }
  get done() {
    return this.o === this.b.length;
  }
  u8(): number {
    const v = this.b[this.o];
    if (v === undefined) throw new TxCheckError("malformed");
    this.o++;
    return v;
  }
  /**
   * Solana compact-u16 (1–3 bytes, little-endian base-128), canonical only: no trailing zero
   * byte (over-long encoding) and nothing above 0xffff, as the Solana runtime requires.
   */
  cu16(): number {
    let value = 0;
    for (let i = 0; i < 3; i++) {
      const byte = this.u8();
      if (i === 2 && byte > 0x03) throw new TxCheckError("malformed");
      if (i > 0 && byte === 0) throw new TxCheckError("malformed");
      value |= (byte & 0x7f) << (7 * i);
      if ((byte & 0x80) === 0) return value;
    }
    throw new TxCheckError("malformed");
  }
  bytes(n: number): Uint8Array {
    if (this.o + n > this.b.length) throw new TxCheckError("malformed");
    const out = this.b.subarray(this.o, this.o + n);
    this.o += n;
    return out;
  }
}

/**
 * The IOC order packet, as `@ellipsis-labs/rise` 0.11.1 encodes it (getPlaceMarketOrderEncoder:
 * discriminator, tag 2, then getImmediateOrCancelOrderPacketEncoder): side u8, priceInTicks
 * Option<u64>, numBaseLots u64, numQuoteLots Option<u64>, minBaseLotsToFill u64,
 * minQuoteLotsToFill u64, selfTradeBehavior u8, matchLimit Option<u64>, clientOrderId u128,
 * lastValidSlot Option<u64>, orderFlags u8, cancelExisting bool. Options are a u8 tag (0 none,
 * 1 some) then the value; integers little-endian. A test round-trips the SDK's own encoder.
 */
export interface DecodedMarketOrder {
  side: "long" | "short";
  priceInTicks: bigint | null;
  numBaseLots: bigint;
  numQuoteLots: bigint | null;
  minBaseLotsToFill: bigint;
  minQuoteLotsToFill: bigint;
  selfTradeBehavior: number;
  matchLimit: bigint | null;
  clientOrderId: bigint;
  lastValidSlot: bigint | null;
  orderFlags: number;
  cancelExisting: boolean;
}

/** Decode PlaceMarketOrder instruction data; throws "order-instruction" on any other shape. */
export function decodeMarketOrderData(data: Uint8Array): DecodedMarketOrder {
  const bad = () => new TxCheckError("order-instruction");
  let o = 0;
  const need = (n: number) => {
    if (o + n > data.length) throw bad();
  };
  const u8 = () => {
    need(1);
    return data[o++] as number;
  };
  const u64 = () => {
    need(8);
    let v = 0n;
    for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(data[o + i] as number);
    o += 8;
    return v;
  };
  const opt = () => {
    const tag = u8();
    if (tag === 0) return null;
    if (tag !== 1) throw bad();
    return u64();
  };
  const bool = () => {
    const b = u8();
    if (b > 1) throw bad();
    return b === 1;
  };
  for (const b of PLACE_MARKET_ORDER_DISCRIMINATOR) if (u8() !== b) throw bad();
  if (u8() !== IOC_PACKET_TAG) throw bad();
  const sideByte = u8();
  if (sideByte > 1) throw bad();
  const out: DecodedMarketOrder = {
    side: sideByte === 0 ? "long" : "short",
    priceInTicks: opt(),
    numBaseLots: u64(),
    numQuoteLots: opt(),
    minBaseLotsToFill: u64(),
    minQuoteLotsToFill: u64(),
    selfTradeBehavior: u8(),
    matchLimit: opt(),
    clientOrderId: (() => {
      const lo = u64();
      return (u64() << 64n) | lo;
    })(),
    lastValidSlot: opt(),
    orderFlags: u8(),
    cancelExisting: bool(),
  };
  if (o !== data.length) throw bad();
  return out;
}

const toLots = (v: string | bigint): bigint | null => {
  if (typeof v === "bigint") return v;
  return typeof v === "string" && /^\d{1,20}$/.test(v) ? BigInt(v) : null;
};

/** Throws "order-params" unless the decoded packet is exactly the expected plain IOC order. */
function checkOrderParams(d: DecodedMarketOrder, e: ExpectedMarketOrder): void {
  const lots = toLots(e.baseLots);
  const ticks = toLots(e.priceInTicks);
  if (
    lots === null ||
    ticks === null ||
    lots <= 0n ||
    ticks <= 0n ||
    d.side !== e.side ||
    d.numBaseLots !== lots ||
    d.priceInTicks !== ticks ||
    // Fill in full within the price limit or not at all; no other caps, ids, expiry slots or flags.
    d.minBaseLotsToFill !== lots ||
    d.numQuoteLots !== null ||
    d.minQuoteLotsToFill !== 1n ||
    d.selfTradeBehavior !== 0 ||
    d.matchLimit !== null ||
    d.clientOrderId !== 0n ||
    d.lastValidSlot !== null ||
    d.orderFlags !== 0 ||
    d.cancelExisting
  ) {
    throw new TxCheckError("order-params");
  }
}

interface ParsedIx {
  programIndex: number;
  accounts: number[];
  data: Uint8Array;
}

/** Throws {@link TxCheckError} unless `txBase64` is exactly the accepted order shape. */
export function verifyOrderTx(txBase64: string, expected: OrderTxExpectation): VerifiedOrderTx {
  if (typeof txBase64 !== "string" || txBase64.length === 0 || txBase64.length > 2048) {
    throw new TxCheckError("malformed");
  }
  const r = new Reader(base64ToBytes(txBase64));
  const phoenix = expected.phoenixProgramId ?? PHOENIX_PROGRAM;

  const numSigs = r.cu16();
  const signatures = r.bytes(64 * numSigs);
  const prefix = r.u8();
  if ((prefix & 0x80) === 0 || (prefix & 0x7f) !== 0) throw new TxCheckError("not-v0");
  const numRequired = r.u8();
  const numReadonlySigned = r.u8();
  const numReadonlyUnsigned = r.u8();
  if (numRequired !== 1 || numSigs !== 1) throw new TxCheckError("signers");
  if (signatures.some((b) => b !== 0)) throw new TxCheckError("already-signed");

  const numKeys = r.cu16();
  if (numKeys < 1 || numReadonlySigned >= numRequired || numRequired + numReadonlyUnsigned > numKeys) {
    throw new TxCheckError("malformed");
  }
  const keys: string[] = [];
  for (let i = 0; i < numKeys; i++) keys.push(encodeBase58(r.bytes(32)));
  const recentBlockhash = encodeBase58(r.bytes(32));

  const ixs: ParsedIx[] = [];
  const numIx = r.cu16();
  for (let i = 0; i < numIx; i++) {
    const programIndex = r.u8();
    const accounts: number[] = [];
    const n = r.cu16();
    for (let j = 0; j < n; j++) accounts.push(r.u8());
    const data = r.bytes(r.cu16());
    if (programIndex >= numKeys || accounts.some((a) => a >= numKeys)) throw new TxCheckError("malformed");
    ixs.push({ programIndex, accounts, data });
  }
  if (r.cu16() !== 0) throw new TxCheckError("lookup-tables");
  if (!r.done) throw new TxCheckError("malformed");

  const feePayer = keys[0] as string;
  if (feePayer !== expected.feePayer) throw new TxCheckError("fee-payer");

  const programIds = ixs.map((ix) => keys[ix.programIndex] as string);
  if (programIds.length !== 2 || programIds[0] !== COMPUTE_BUDGET_PROGRAM || programIds[1] !== phoenix) {
    throw new TxCheckError("programs");
  }
  const [cu, order] = ixs as [ParsedIx, ParsedIx];
  // SetComputeUnitLimit: discriminator 2 + u32, no accounts. (No SetComputeUnitPrice: no priority fee.)
  if (cu.accounts.length !== 0 || cu.data.length !== 5 || cu.data[0] !== 2) {
    throw new TxCheckError("compute-budget");
  }

  if (
    typeof expected.recentBlockhash !== "string" ||
    expected.recentBlockhash.length === 0 ||
    recentBlockhash !== expected.recentBlockhash
  ) {
    throw new TxCheckError("blockhash");
  }

  // The order instruction itself: a fully decoded IOC market order, fixed account layout, the
  // wallet's own trader account and the ticket's market, side, size and price limit.
  const decoded = decodeMarketOrderData(order.data);
  const acc = order.accounts;
  const key = (i: number) => keys[acc[i] as number];
  if (
    acc.length < MIN_ORDER_ACCOUNTS ||
    key(0) !== phoenix ||
    key(1) !== PHOENIX_LOG_AUTHORITY ||
    key(2) !== PHOENIX_GLOBAL_CONFIG ||
    acc[3] !== 0
  ) {
    throw new TxCheckError("order-instruction");
  }
  if (key(4) !== expected.traderAccount) throw new TxCheckError("trader-account");
  // Orderbook then spline collection close the account list (after the variable-length arenas).
  if (key(acc.length - 2) !== expected.order.marketAccount) throw new TxCheckError("order-params");
  checkOrderParams(decoded, expected.order);

  const isWritable = (i: number) =>
    i < numRequired ? i < numRequired - numReadonlySigned : i < numKeys - numReadonlyUnsigned;
  // Fee payer plus the order's own accounts from the global config on; never the program or log authority.
  const allowed = new Set([0, ...acc.slice(2)]);
  const writable: string[] = [];
  for (let i = 0; i < numKeys; i++) {
    if (!isWritable(i)) continue;
    if (!allowed.has(i) || i === cu.programIndex || i === order.programIndex || i === acc[1]) {
      throw new TxCheckError("writable-accounts");
    }
    writable.push(keys[i] as string);
  }
  return { feePayer, recentBlockhash, programIds, writable };
}

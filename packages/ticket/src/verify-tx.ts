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

export interface OrderTxExpectation {
  /** The connected wallet; must be the only signer and the fee payer. */
  feePayer: string;
  /** The wallet's trader PDA (index 0, subaccount 0), derived by the caller from `feePayer`. */
  traderAccount: string;
  /** Phoenix program id; defaults to {@link PHOENIX_PROGRAM}. */
  phoenixProgramId?: string;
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

  // The order instruction itself: market-order discriminator + IOC packet, fixed account layout,
  // and the wallet's own trader account.
  const d = order.data;
  if (
    d.length <= PLACE_MARKET_ORDER_DISCRIMINATOR.length ||
    PLACE_MARKET_ORDER_DISCRIMINATOR.some((b, i) => d[i] !== b) ||
    d[PLACE_MARKET_ORDER_DISCRIMINATOR.length] !== IOC_PACKET_TAG
  ) {
    throw new TxCheckError("order-instruction");
  }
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
